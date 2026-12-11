# Long Stock Tiling for ncSender

Plan and export a long CNC job as separate, single-axis tiles. Use a file from disk or the program currently loaded in ncSender. Machine profiles are stored in ncSender’s plugin settings.

## Install

Long Stock Tiling requires ncSender 2.0.368 or newer.

1. Open the [latest release](https://github.com/jennib/ncsender-tiling-plugin/releases/latest). Under **Assets**, download `app.rapidcam.woodworking-tiler_v<version>.zip`.
2. In ncSender, open **Settings → Plugin Manager**, choose **Install from a ZIP file**, and select the downloaded ZIP.
3. Enable **Long Stock Tiling** in Plugin Manager, then open it from the **Plugins** tab in the console area.

## Tile a job

1. Choose a single-tool RapidCAM export. Select a machine profile or add your own. The editable LongMill Mk2.5 preset starts at 762 × 762 mm. Enter the usable travel for your setup. Enter dimensions in millimeters or inches. Profiles are stored in millimeters.
2. Choose the stock sliding axis. Set travel overlap to leave room on both sides of the seam. Check the stock surface and clearance Z against the source Z datum and your clamps. Select **Preview tiles**. Use **+** and **−** to zoom, drag or use the pan buttons to move around, and choose **Fit** to show the whole job. Use **Full screen** in the header for a larger preview.
3. Measure each **CAM mark** from the original CAM zero and mark it on the stock or fixture. Use a fixed straight fence to keep the stock aligned. Set the indicated work offset’s X0/Y0 at the first mark and keep the original Z datum. A CAM mark can fall outside the stock if the cutter path runs past an edge.
4. Select **Load tile 1 in ncSender**, inspect the loaded program, and dry-run it with the spindle disabled before cutting. The original job stays in the plugin as you load individual tiles. Between tiles, choose the next tile tab, stop the spindle, retract, slide the stock along the fence, re-clamp, and verify XY and Z before loading the next tile. **Download G-code** saves a copy to disk.
5. A cut crossing a seam may need a new vertical entry. The preview shows these points and asks for a plunge feed and cutter confirmation for each affected tile. When your tool or setup requires a ramp at the seam, split that operation in CAM with a suitable entry.

Tile files use absolute millimeter coordinates, the source work offset number, and the source Z datum. Install the source tool and clear tool-length compensation before establishing Z zero. Travel is checked for tool centerlines. Verify cutter clearance, clamping, stock support, and work offsets before machining.

## Register stock with the end mill

Select **End mill registration** under **Alignment method**, then click the blue strip on the toolpath preview to place the first hole. For a measured location, use **Enter coordinates manually** and measure from the original CAM zero. The blue strip shows machine reach. Check that every numbered hole lands in waste stock and clears the clamps and toolpath.

Confirm the installed cutter diameter. The starting hole settings add 0.10 mm to the cutter diameter and use a 1 mm depth. When the source program contains a straight plunge, the plugin starts with its lowest plunge feed. Use **Adjust hole fit, depth, or feed** to change these values or to enter a feed when the source has none. Verify the slip fit on scrap and use an end mill that can plunge at the chosen depth and feed.

1. **Set the first XY zero.** Clamp the stock along a fixed fence parallel to the slide axis. Locate the original CAM origin, jog to the first hole position and set the indicated work offset’s X0/Y0 there. Keep the source Z datum. Review the hole locations and confirm the setup in the guide.
2. **Run the tile.** Load the indexed tile into ncSender, inspect it, and dry-run it before cutting. The first file mills holes for the first and second positions. Each subsequent file mills the next hole before the main cuts. When another tile remains, the file retracts, stops the spindle, and parks at X0/Y0.
3. **Index the stock.** Select **Tile finished**. With the spindle stopped and the cutter raised, slide the stock along the fence until the next hole is beneath the cutter. Jog Z down until the stationary cutter seats without force. Reclamp, retract, and verify Z. Keep the saved XY zero for every tile. Confirm the setup to load the next tile.

## G-code scope

Single-tool 3-axis milling with separate Z clearance and XY rapid moves. The parser supports `G0`–`G3`, XY arcs with incremental `I/J` or `R`, helical Z, metric or inch source units, absolute and incremental positions, one `G54`–`G59` workspace, and common spindle and coolant controls. XY arcs are converted to short line segments. The exporter inserts clearance traverses between cutting sections. Unsupported instructions such as probing, canned cycles, multi-tool changes, and rotary motion report the source line.

## Build and test

Run `python build.py` (or `python3 build.py`) to generate the ZIP in `dist/`. Run `npm test` with Node.js 22 or newer.
