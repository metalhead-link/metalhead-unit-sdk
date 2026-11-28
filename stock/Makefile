# All the example plugins in one unit file, /units/Stock.unt: upload this one instead of the
# separate VUMeter, Drums, YAFR and ClipGrid files (a plugin can only be loaded once, so a
# card with both loads whichever file comes first and refuses the other).
NAME := stock
BUNDLE := Stock
PLUGINS := vumeter_plugin drums_plugin yafr_plugin clipgrid_plugin
SRCS := ../vumeter/vumeter.c ../drums/drums.c ../yafr/yafr.c ../clipgrid/clipgrid.c

include ../unit.mk

# The Drums unit's faceplate, from its own directory (drums/faceplates/Drums.html)
FACEPLATES += Drums=$(BUILD)/faceplates/Drums.html
$(BUILD)/faceplates/Drums.html: ../drums/faceplates/Drums.html $(UNITS_DIR)/faceplates/kit.css $(UNITS_DIR)/faceplates/kit.js $(UNITS_DIR)/tools/faceplate.py
	python3 $(UNITS_DIR)/tools/faceplate.py --kit $(UNITS_DIR)/faceplates $< $@
