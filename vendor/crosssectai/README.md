# CrossSectAI: Cross-Section Parameter Extraction using Artificial Intelligence

Bridges are vital components of transportation infrastructure, but many, particularly in countries like Germany, urgently require maintenance due to aging. Digital methods such as Building Information Modeling (BIM) and Digital Twinning support efficient maintenance planning. However, these methods rely heavily on accurate digital models, which are often unavailable for existing bridges. Consequently, digital reconstruction from construction drawings becomes necessary. Automating this reconstruction significantly accelerates the adoption of BIM and Digital Twinning for bridge maintenance.

This repository provides an implementation of the end-to-end pipeline introduced in our paper. BridgePlan supplies a manually selected cross-section crop, which SAM 2.1 Tiny converts into a pixel-wise mask. The pipeline fits slab, T-girder, and tapered-T parametric templates to that mask and exports the lowest-loss result.

---

## Usage

### Setup

See below for quickstart installation and usage examples. 

<details open>
<summary>Install</summary>

Within Geo Labeler, install the CrossSectAI extra and download the public SAM 2.1 Tiny
checkpoint with:

```bash
uv run --extra crosssectai plan-labeler-crosssectai-setup
```

The user-selected crop should substantially contain one cross-section. The pipeline evaluates all
supported templates and exports the fit with the lowest CIoU loss.
</details>

<details open>
<summary>Usage</summary>

You can use CrossSectAI directly from the Command Line Interface:

```bash
uv run --extra crosssectai python vendor/crosssectai/main.py \
  -i <input_path> -o <output_dir> [-c <config_path>]
```

The command accepts the following arguments:

- `-i`, `--input`   **(required)** Path to a PNG image or a folder containing PNG images.

- `-o`, `--output`  **(required)** Path to the output directory.

- `-c`, `--config`  Path to the YAML configuration file. Defaults to `default.yaml`.


### Example

To run the included example, execute the following command from the project root:

```bash
uv run --extra crosssectai python vendor/crosssectai/main.py -i examples/img.png -o ./
```

</details>


### GeoJSON export

For each processed image, a `<image_stem>.geojson` file is written to the output directory — this is the only output the pipeline produces. It contains a `FeatureCollection` with one fitted `Polygon` feature in image-pixel coordinates. The polygon coordinates are centered on their bounding-box center (i.e. translated so the box center maps to `(0, 0)`), rather than being left relative to the image's top-left corner. Feature `properties` include an `id`, the selected template `name` (e.g. `"Slab Girder"`), the fitted-polygon `color` (from `default.yaml`), the absolute image-pixel `center` the polygon's coordinates are relative to, and a `created_at` timestamp.



## License

This software is licensed under [MIT License](/LICENSE).
