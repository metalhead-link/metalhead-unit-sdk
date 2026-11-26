# A unit file with one plugin: build/aarch64/synth.unt (Raspberry Pi 4 and 5), build/arm32/synth.unt
# (BeagleBone Black), build/wasm/synth.wasm (Node, browsers). `make test`, `make wasm-test` and
# `make dev` as for every unit (../README.md, ../wasm/README.md). SDK= points at the SDK when
# this directory has moved out of it (tools/newunit.py writes that for you).
SDK ?= ..
NAME := synth
BUNDLE := Synth
PLUGINS := synth_plugin
SRCS := synth.c
LIBM := 1
EXTRA_CFLAGS := -fno-math-errno
FACEPLATE_SOURCES := Synth

include $(SDK)/unit.mk
