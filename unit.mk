# Shared build rules for loadable units. A unit file is a bundle of plugins; its Makefile sets
# NAME (the output file), BUNDLE (the name on the device: /units/<BUNDLE>.unt), PLUGINS (the
# UnitPluginEntry function of each plugin, in order) and SRCS, and includes this file:
#
#   NAME := vumeter
#   BUNDLE := VUMeter
#   PLUGINS := vumeter_plugin
#   SRCS := vumeter.c
#   include ../unit.mk
#
# SRCS may name sources in other unit directories (see stock/Makefile), and C++ sources (.cc,
# .cpp). unit_entry() comes from a generated $(BUILD)/<machine>/bundle.c (UNIT_BUNDLE in
# unit_abi.h).
#
# Plugins for one board only (too heavy for the BeagleBone, say) go in PLUGINS_arm32 or
# PLUGINS_aarch64, with their sources in SRCS_arm32 or SRCS_aarch64; they come after PLUGINS
# in the bundle. LIBM := 1 links newlib's libm (sinf, powf, ...; see common/unitrt.c).
# FACEPLATES := Plugin=file.html ... puts plugins' faceplates into the file (doc/faceplates.md).
# FACEPLATE_SOURCES := Plugin ... is the short way for pages in faceplates/<Plugin>.html that use
# the kit (faceplates/ here): each is inlined (tools/faceplate.py) and added to FACEPLATES.
#
# Output, one per board (upload the one for yours with the web UI, or copy it to /units/
# on the SD card):
#   $(BUILD)/arm32/$(NAME).unt      BeagleBone Black
#   $(BUILD)/aarch64/$(NAME).unt    Raspberry Pi 4 and 5
# `make arm32` or `make aarch64` builds just one.
#
# `make wasm` builds the same plugins (all of them, as the host test does) for WebAssembly:
# $(BUILD)/wasm/$(NAME).wasm, with the faceplates inside, for Node, pages and AudioWorklets
# (wasm/README.md). `make wasm-test` renders every plugin there and natively and compares.
# `make dev` serves a page that plays the unit in the browser and rebuilds it on every save.

UNITS_DIR := $(patsubst %/,%,$(dir $(lastword $(MAKEFILE_LIST))))
BUILD ?= build

# Faceplates written against the kit: faceplates/<Plugin>.html, inlined into build/faceplates/
FACEPLATES += $(foreach p,$(FACEPLATE_SOURCES),$(p)=$(BUILD)/faceplates/$(p).html)
$(BUILD)/faceplates/%.html: faceplates/%.html $(UNITS_DIR)/faceplates/kit.css $(UNITS_DIR)/faceplates/kit.js $(UNITS_DIR)/tools/faceplate.py
	python3 $(UNITS_DIR)/tools/faceplate.py --kit $(UNITS_DIR)/faceplates $< $@

# BeagleBone Black: the same toolchain and libgcc variant as the firmware (ARM, not Thumb;
# see LD_OPTS in metalhead-firmware's ccs/wormhole/Makefile)
# Found on the PATH (Debian's gcc-arm-none-eabi), else Arm's macOS install
CROSSPATH ?= $(or $(patsubst %/,%,$(dir $(shell command -v arm-none-eabi-gcc 2>/dev/null))),/Applications/ARM/bin)
CC_arm32 := $(CROSSPATH)/arm-none-eabi-gcc
OBJDUMP_arm32 := $(CROSSPATH)/arm-none-eabi-objdump
LIBGCC_arm32 ?= $(firstword $(wildcard /usr/lib/gcc/arm-none-eabi/*/arm/v5te/hard/libgcc.a $(CROSSPATH)/../lib/gcc/arm-none-eabi/*/arm/v5te/hard/libgcc.a))
CFLAGS_arm32 := -mcpu=cortex-a8 -mfpu=neon -mfloat-abi=hard -marm

# Raspberry Pi 4 and 5: the same toolchain as metalhead-firmware's rpi5/metalhead. One file for
# both, so ARMv8.0 code (the Pi 4's Cortex-A72 has none of the Pi 5's ARMv8.2: no LSE atomics,
# dot product or half-precision arithmetic), scheduled for the Pi 5's Cortex-A76
# Found on the PATH, else the newest Arm GNU Toolchain in /Applications (macOS)
CROSSPATH_AARCH64 ?= $(or $(patsubst %/,%,$(dir $(shell command -v aarch64-none-elf-gcc 2>/dev/null))),$(lastword $(sort $(wildcard /Applications/ArmGNUToolchain/*/aarch64-none-elf/bin))),/Applications/ArmGNUToolchain/aarch64-none-elf/bin)
CC_aarch64 := $(CROSSPATH_AARCH64)/aarch64-none-elf-gcc
OBJDUMP_aarch64 := $(CROSSPATH_AARCH64)/aarch64-none-elf-objdump
LIBGCC_aarch64 ?= $(shell $(CC_aarch64) -print-libgcc-file-name 2>/dev/null)
CFLAGS_aarch64 := -march=armv8-a+crc -mtune=cortex-a76

CXX_arm32 := $(CROSSPATH)/arm-none-eabi-g++
LIBM_arm32 ?= $(firstword $(wildcard /usr/lib/arm-none-eabi/newlib/arm/v5te/hard/libm.a $(CROSSPATH)/../arm-none-eabi/lib/arm/v5te/hard/libm.a))
CXX_aarch64 := $(CROSSPATH_AARCH64)/aarch64-none-elf-g++
LIBM_aarch64 ?= $(shell $(CC_aarch64) -print-file-name=libm.a 2>/dev/null)

# -fstack-usage: a .su file per object with each function's stack frame, for `make stack`
# (a unit gets 32 KB of stack on the device)
COMMON_FLAGS := -O2 -g -Wall -fstack-usage \
		-fpie -fno-common \
		-fno-exceptions -fno-unwind-tables -fno-asynchronous-unwind-tables \
		-ffunction-sections -fdata-sections \
		-I$(UNITS_DIR)/include

CFLAGS := $(COMMON_FLAGS) -std=gnu11 -ffreestanding -fno-builtin-printf $(EXTRA_CFLAGS)

# Not -ffreestanding: it takes away <cmath> and <algorithm>. The headers are fine, it's only the
# C and C++ libraries that units can't link. No RTTI, exceptions, thread-safe statics or atexit:
# each needs a runtime that units don't have.
CXXFLAGS := $(COMMON_FLAGS) -std=gnu++14 -fno-rtti -fno-threadsafe-statics -fno-use-cxa-atexit \
		$(EXTRA_CXXFLAGS)

LDFLAGS := -nostdlib -nostartfiles -pie \
		-Wl,--no-dynamic-linker -Wl,-T,$(UNITS_DIR)/unit.ld -Wl,--gc-sections \
		-Wl,-z,max-page-size=16 -Wl,--build-id=none -Wl,--no-warn-rwx-segments

MACHINES := arm32 aarch64

ifeq ($(strip $(BUNDLE)),)
$(error $(NAME): set BUNDLE, the unit file's name on the device)
endif
ifeq ($(strip $(PLUGINS) $(PLUGINS_arm32) $(PLUGINS_aarch64)),)
$(error $(NAME): set PLUGINS, the plugin entry functions)
endif

empty :=
comma := ,
space := $(empty) $(empty)

all: $(MACHINES)

# The sources and plugins of machine $(1); a source listed twice is compiled once
machine_srcs = $(sort $(SRCS) $(SRCS_$(1)))
machine_plugins = $(strip $(PLUGINS) $(PLUGINS_$(1)))

# Objects are named after the path of their source file (../vumeter/vumeter.c is
# vumeter_vumeter.o): many sources in a bigger tree share a file name.
obj = $(BUILD)/$(1)/$(subst /,_,$(subst ../,,$(basename $(2)))).o

# $(1) machine, $(2) source file
define SOURCE_RULE
$(call obj,$(1),$(2)): $(2) $(UNITS_DIR)/include/unit_abi.h
	@test -x $(CC_$(1)) || { echo "no $(1) compiler at $(CC_$(1)): put it on the PATH or set $(if $(filter arm32,$(1)),CROSSPATH,CROSSPATH_AARCH64)= (the SDK's README.md)" >&2; exit 1; }
	@mkdir -p $$(dir $$@)
	$(if $(filter %.c,$(2)),$(CC_$(1)) $(CFLAGS_$(1)) $(CFLAGS),$(CXX_$(1)) $(CFLAGS_$(1)) $(CXXFLAGS)) -c -o $$@ $$<
endef
$(foreach m,$(MACHINES),$(foreach s,$(call machine_srcs,$(m)) $(BUILD)/$(m)/bundle.c,$(eval $(call SOURCE_RULE,$(m),$(s)))))

# bundle.c of each machine (and of the host test), with UNIT_BUNDLE for its plugins. The plugin
# list can change without a file changing (`make ONLY=...` in metalhead-mutable-units), so it's generated every
# time but only replaced when it differs: an unchanged one doesn't rebuild the unit.
$(BUILD)/%/bundle.c: FORCE
	@mkdir -p $(dir $@)
	@{ printf '/* Generated by unit.mk from Makefile */\n#include <unit_abi.h>\n'; \
	  for p in $(bundle_plugins); do printf 'UnitPluginEntry %s;\n' $$p; done; \
	  printf 'UNIT_BUNDLE("%s", %s);\n' '$(BUNDLE)' '$(subst $(space),$(comma) ,$(bundle_plugins))'; } > $@.new
	@if cmp -s $@.new $@; then rm $@.new; else mv $@.new $@; echo "generated $@"; fi
bundle_plugins = $(if $(filter host wasm,$*),$(HOST_PLUGINS),$(call machine_plugins,$*))

FORCE:

define MACHINE_RULES
$(1): $(BUILD)/$(1)/$(NAME).unt

# No loop-to-memcpy/memset pattern matching here: it would turn these into calls to themselves.
$(BUILD)/$(1)/unitrt.o: $(UNITS_DIR)/common/unitrt.c
	@mkdir -p $$(dir $$@)
	$(CC_$(1)) $(CFLAGS_$(1)) $(CFLAGS) -fno-tree-loop-distribute-patterns -c -o $$@ $$<

$(BUILD)/$(1)/$(NAME).elf: $(foreach s,$(call machine_srcs,$(1)) $(BUILD)/$(1)/bundle.c,$(call obj,$(1),$(s))) \
		$(BUILD)/$(1)/unitrt.o $(UNITS_DIR)/unit.ld
	$(CC_$(1)) $(CFLAGS_$(1)) $(CFLAGS) $(LDFLAGS) -o $$@ $$(filter %.o,$$^) $(if $(LIBM),$(LIBM_$(1))) $(LIBGCC_$(1))

$(BUILD)/$(1)/$(NAME).unt: $(BUILD)/$(1)/$(NAME).elf $(UNITS_DIR)/tools/mkunit.py $(UNITS_DIR)/tools/unitfile.py \
		$(foreach f,$(FACEPLATES),$(lastword $(subst =, ,$(f))))
	python3 $(UNITS_DIR)/tools/mkunit.py $(foreach f,$(FACEPLATES),--faceplate $(f)) $$< $$@

disasm-$(1): $(BUILD)/$(1)/$(NAME).elf
	$(OBJDUMP_$(1)) -d -r $$<
endef
$(foreach m,$(MACHINES),$(eval $(call MACHINE_RULES,$(m))))

# `make test`: the plugins of both boards compiled for the Mac and run through the ABI by
# tools/unittest.c, with the address and undefined-behaviour sanitizers.
# TEST_ARGS="-v -r <sd card folder> -w <folder for WAV renders>".
# clang where there is one (macOS), else gcc (Linux): both have the sanitizers
HOST_CC ?= $(if $(shell command -v clang 2>/dev/null),clang,gcc)
HOST_CXX ?= $(if $(shell command -v clang++ 2>/dev/null),clang++,g++)
HOST_FLAGS := -O1 -g -Wall -fsanitize=address,undefined -fno-sanitize-recover=undefined -I$(UNITS_DIR)/include
HOST_PLUGINS := $(strip $(PLUGINS) $(PLUGINS_arm32) $(PLUGINS_aarch64))
HOST_SRCS := $(sort $(SRCS) $(SRCS_arm32) $(SRCS_aarch64))

define HOST_SOURCE_RULE
$(call obj,host,$(1)): $(1) $(UNITS_DIR)/include/unit_abi.h
	@mkdir -p $$(dir $$@)
	$(if $(filter %.c,$(1)),$(HOST_CC) $(HOST_FLAGS) -std=gnu11 $(EXTRA_CFLAGS),$(HOST_CXX) $(HOST_FLAGS) -std=gnu++14 $(EXTRA_CXXFLAGS)) -c -o $$@ $$<
endef
$(foreach s,$(HOST_SRCS) $(BUILD)/host/bundle.c $(UNITS_DIR)/tools/unittest.c $(UNITS_DIR)/tools/describe.c,$(eval $(call HOST_SOURCE_RULE,$(s))))

$(BUILD)/host/unittest: $(foreach s,$(HOST_SRCS) $(BUILD)/host/bundle.c $(UNITS_DIR)/tools/unittest.c,$(call obj,host,$(s)))
	$(HOST_CXX) $(HOST_FLAGS) -o $@ $^

test: $(BUILD)/host/unittest
	$(BUILD)/host/unittest $(TEST_ARGS)

# `make describe`: the plugins and their parameters as JSON (tools/describe.c), for a store or a
# faceplate preview: $(BUILD)/describe.json.
$(BUILD)/host/describe: $(foreach s,$(HOST_SRCS) $(BUILD)/host/bundle.c $(UNITS_DIR)/tools/describe.c,$(call obj,host,$(s)))
	$(HOST_CXX) $(HOST_FLAGS) -o $@ $^

$(BUILD)/describe.json: $(BUILD)/host/describe
	$< > $@

describe: $(BUILD)/describe.json

# --- WebAssembly (wasm/README.md) -------------------------------------------------------------
# clang with the wasm32 target, wasm-ld, wasi-libc and, for C++ units, its libc++ (Debian:
# clang-14 lld-14 wasi-libc libc++-14-dev-wasm32 libc++abi-14-dev-wasm32; elsewhere wasi-sdk,
# with WASM_SYSROOT=<wasi-sdk>/share/wasi-sysroot). Units are compiled as they are; unitwasm.c
# is the host side of the ABI inside the module.
WASM_CC ?= $(or $(shell command -v clang-14 2>/dev/null),clang)
WASM_CXX ?= $(or $(shell command -v clang++-14 2>/dev/null),clang++)
WASM_SYSROOT ?=
WASM_FLAGS := --target=wasm32-wasi $(if $(WASM_SYSROOT),--sysroot=$(WASM_SYSROOT)) -O2 -msimd128 -Wall -I$(UNITS_DIR)/include
WASM_SRCS := $(HOST_SRCS)
# C++ units link libc++; C ones don't need it installed
WASM_LD := $(if $(filter %.cc %.cpp,$(WASM_SRCS)),$(WASM_CXX),$(WASM_CC))
WASM_FACEPLATE_FILES := $(foreach f,$(FACEPLATES),$(lastword $(subst =, ,$(f))))

define WASM_SOURCE_RULE
$(call obj,wasm,$(1)): $(1) $(UNITS_DIR)/include/unit_abi.h
	@mkdir -p $$(dir $$@)
	$(if $(filter %.c,$(1)),$(WASM_CC) $(WASM_FLAGS) -std=gnu11 $(EXTRA_CFLAGS),$(WASM_CXX) $(WASM_FLAGS) -std=gnu++14 -fno-exceptions -fno-rtti -fno-threadsafe-statics $(EXTRA_CXXFLAGS)) -c -o $$@ $$<
endef
$(foreach s,$(WASM_SRCS) $(BUILD)/wasm/bundle.c $(UNITS_DIR)/wasm/unitwasm.c,$(eval $(call WASM_SOURCE_RULE,$(s))))

# A reactor module: no main; _initialize runs C++ static constructors. 1 MB of stack.
$(BUILD)/wasm/$(NAME).wasm: $(foreach s,$(WASM_SRCS) $(BUILD)/wasm/bundle.c $(UNITS_DIR)/wasm/unitwasm.c,$(call obj,wasm,$(s))) \
		$(UNITS_DIR)/tools/wasmfaceplates.py $(WASM_FACEPLATE_FILES)
	$(WASM_LD) --target=wasm32-wasi $(if $(WASM_SYSROOT),--sysroot=$(WASM_SYSROOT)) -mexec-model=reactor -O2 \
		-Wl,-z,stack-size=1048576 -o $@.tmp $(filter %.o,$^) -lm
	python3 $(UNITS_DIR)/tools/wasmfaceplates.py $(foreach f,$(FACEPLATES),--faceplate $(f)) $@.tmp $@
	@rm -f $@.tmp

wasm: $(BUILD)/wasm/$(NAME).wasm

# Every plugin rendered natively (unittest -n -w) and in WebAssembly (tools/render.mjs) with
# the same input; they must agree to within WASM_TOLERANCE steps of 16 bits.
WASM_TOLERANCE ?= 2
wasm-test: $(BUILD)/host/unittest $(BUILD)/wasm/$(NAME).wasm
	@rm -rf $(BUILD)/wasm-test && mkdir -p $(BUILD)/wasm-test/native $(BUILD)/wasm-test/wasm
	$(BUILD)/host/unittest -n -l 2 -w $(BUILD)/wasm-test/native > $(BUILD)/wasm-test/native.log
	node $(UNITS_DIR)/tools/render.mjs $(BUILD)/wasm/$(NAME).wasm -l 2 -w $(BUILD)/wasm-test/wasm > $(BUILD)/wasm-test/wasm.log
	python3 $(UNITS_DIR)/tools/wavcompare.py --tolerance $(WASM_TOLERANCE) $(BUILD)/wasm-test/native $(BUILD)/wasm-test/wasm

# The dev page (tools/devserver.mjs): http://127.0.0.1:8090/, the unit rebuilt and reloaded on
# every save. DEV_ARGS="--port 8091 --sd <folder> --configui <dir>" and so on.
DEV_ARGS ?=
dev: $(BUILD)/wasm/$(NAME).wasm
	node $(UNITS_DIR)/tools/devserver.mjs --wasm $(BUILD)/wasm/$(NAME).wasm --watch . \
		--make "$(MAKE) --no-print-directory wasm $(if $(filter command line,$(origin SDK)),SDK=$(SDK)) $(if $(filter command line,$(origin BUILD)),BUILD=$(BUILD))" $(DEV_ARGS)

# The largest stack frames, per machine. A unit gets 32 KB of stack on the device; recursion and
# calls nest frames, so leave room. Overflowing it stops the plugin (README.md).
stack: all
	@for m in $(MACHINES); do echo "$$m:"; cat $(BUILD)/$$m/*.su 2>/dev/null | \
		awk -F '\t' '{ print $$2 "\t" $$1 }' | sort -n -r | head -8 | \
		awk -F '\t' '{ printf "  %6d bytes  %s\n", $$1, $$2 }'; done

clean:
	rm -rf $(BUILD)

.PHONY: all clean test describe stack wasm wasm-test dev FORCE $(MACHINES) $(foreach m,$(MACHINES),disasm-$(m))
