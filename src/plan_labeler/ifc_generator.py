"""IFC4 bridge model generator using ifcopenshell."""

from __future__ import annotations

import math
import os
import tempfile
from pathlib import Path

import ifcopenshell
import ifcopenshell.api
import ifcopenshell.api.aggregate
import ifcopenshell.api.context
import ifcopenshell.api.root
import ifcopenshell.api.spatial
import ifcopenshell.api.unit

# Lengths below this are treated as zero when deriving direction and shear.
_MIN_LENGTH_M = 1e-9


def generate_bridge_ifc(  # noqa: PLR0912, PLR0913, PLR0915
    point1: tuple[float, float],
    point2: tuple[float, float],
    px_per_meter: float,
    bridge_name: str = "Bruecke",
    origin_x: float = 0.0,
    origin_y: float = 0.0,
    origin_z: float = 0.0,
    side_offset_m: float = 0.0,
    road_axis_angle_rad: float | None = None,
    profile_width_m: float = 10.0,
    profile_height_m: float = 1.0,
    profile_points_m: list[list[float]] | None = None,
    crs: str | None = None,
    world_point1: tuple[float, float] | None = None,
    world_point2: tuple[float, float] | None = None,
) -> bytes:
    """Generate an IFC4 file representing a bridge from a 2D axis and scale.

    The bridge deck is modelled by extruding a cross-section profile along the
    bridge axis (element local +Y).  Two profile modes are supported:

    * **Rectangle** (default): a ``profile_width_m x profile_height_m`` box built
      with ``_make_box_brep``.
    * **Arbitrary polygon**: caller supplies ``profile_points_m`` as a list of
      ``[x, z]`` pairs in metres, already centred at (0, 0) in the local XZ plane.
      The polygon is extruded with oblique end-faces so that both abutments are
      parallel to the road axis (Schiefwinkel geometry).

    Parameters
    ----------
    point1 : tuple[float, float]
        Start point of the bridge axis (x, y) in image pixel coordinates.
    point2 : tuple[float, float]
        End point of the bridge axis (x, y) in image pixel coordinates.
    px_per_meter : float
        Scale factor: number of pixels per meter.
    bridge_name : str, optional
        Name used for the bridge element in the IFC model.
    origin_x : float, optional
        World X coordinate (metres) of the bridge start point.
    origin_y : float, optional
        World Y coordinate (metres) of the bridge start point.
    origin_z : float, optional
        World Z coordinate (metres, elevation) of the bridge start point.
    side_offset_m : float, optional
        Lateral offset in metres, applied perpendicular to the bridge axis
        (positive = left when looking along the axis).
    road_axis_angle_rad : float or None, optional
        Direction of the crossed road on the sheet (radians, Y flipped so 0 is
        sheet horizontal). World bridge points do not change this angle: the
        shear is taken from the pixel axis and this angle, then the solid is
        placed with the world direction. *None* means sheet horizontal.
    profile_width_m : float, optional
        Cross-section width in metres (transverse, element +X direction).
        Used only when ``profile_points_m`` is *None*. Defaults to 10.0 m.
    profile_height_m : float, optional
        Cross-section height in metres (vertical, element ±Z direction).
        Used only when ``profile_points_m`` is *None*. Defaults to 1.0 m.
    profile_points_m : list of [x, z] pairs, optional
        Arbitrary closed polygon in the element local XZ plane (metres, centred).
        When provided, overrides the rectangle defined by ``profile_width_m`` and
        ``profile_height_m``.  The polygon should be defined CCW when viewed from
        the bridge end (+Y direction); the function auto-corrects the winding if
        needed.  The closing vertex (duplicate of first) is removed automatically.

    Returns
    -------
    bytes
        IFC file content as raw bytes (STEP-based text format).

    Raises
    ------
    ValueError
        If the axis has zero length, px_per_meter is not positive, or
        cross-section dimensions are not positive.
    """
    if px_per_meter <= 0:
        msg = f"px_per_meter must be positive, got {px_per_meter}"
        raise ValueError(msg)
    if profile_width_m <= 0:
        msg = f"profile_width_m must be positive, got {profile_width_m}"
        raise ValueError(msg)
    if profile_height_m <= 0:
        msg = f"profile_height_m must be positive, got {profile_height_m}"
        raise ValueError(msg)

    # ── Bridge axis direction and length ─────────────────────────────────────
    #
    # The skew is an angle on the sheet. It is always taken from the pixel
    # axis (Y flipped) and the sheet road angle, including when georeferencing
    # supplies world endpoints. Those endpoints set the placed direction and
    # the length only. Mixing them into the shear turns the sheet skew into
    # its complement.

    dx_px = point2[0] - point1[0]
    # Flip Y axis: image Y increases downward, IFC Y increases upward
    dy_px = -(point2[1] - point1[1])
    mag_px = math.sqrt(dx_px**2 + dy_px**2)
    if mag_px < _MIN_LENGTH_M:
        msg = "Bridge axis has zero length"
        raise ValueError(msg)
    sheet_dir_x = dx_px / mag_px
    sheet_dir_y = dy_px / mag_px

    if world_point1 is not None and world_point2 is not None:
        dx_m = world_point2[0] - world_point1[0]
        dy_m = world_point2[1] - world_point1[1]
        length_m = math.sqrt(dx_m**2 + dy_m**2)
        if length_m < _MIN_LENGTH_M:
            msg = "Bridge axis has zero length in world coordinates"
            raise ValueError(msg)
        dir_x = dx_m / length_m
        dir_y = dy_m / length_m
    else:
        length_m = mag_px / px_per_meter
        dir_x = sheet_dir_x
        dir_y = sheet_dir_y

    # ── Build IFC model ──────────────────────────────────────────────────────
    model: ifcopenshell.file = ifcopenshell.api.run(  # type: ignore[assignment]
        "project.create_file", version="IFC4"
    )

    project = ifcopenshell.api.run(
        "root.create_entity", model, ifc_class="IfcProject", name=bridge_name
    )

    # Assign SI units explicitly in METRES (the default may fall back to mm)
    length_unit = model.createIfcSIUnit(None, "LENGTHUNIT", None, "METRE")
    area_unit = model.createIfcSIUnit(None, "AREAUNIT", None, "SQUARE_METRE")
    volume_unit = model.createIfcSIUnit(None, "VOLUMEUNIT", None, "CUBIC_METRE")
    model.createIfcUnitAssignment([length_unit, area_unit, volume_unit])

    # Geometry contexts
    model_context = ifcopenshell.api.run(
        "context.add_context", model, context_type="Model"
    )
    body_context = ifcopenshell.api.run(
        "context.add_context",
        model,
        context_type="Model",
        context_identifier="Body",
        target_view="MODEL_VIEW",
        parent=model_context,
    )

    # ── Spatial hierarchy: Project > Site > Building > Storey ───────────────
    site = ifcopenshell.api.run(
        "root.create_entity", model, ifc_class="IfcSite", name="Bauwerk-Standort"
    )
    ifcopenshell.api.run(
        "aggregate.assign_object", model, relating_object=project, products=[site]
    )

    building = ifcopenshell.api.run(
        "root.create_entity", model, ifc_class="IfcBuilding", name=bridge_name
    )
    ifcopenshell.api.run(
        "aggregate.assign_object", model, relating_object=site, products=[building]
    )

    storey = ifcopenshell.api.run(
        "root.create_entity",
        model,
        ifc_class="IfcBuildingStorey",
        name="Bruecken-Ebene",
    )
    ifcopenshell.api.run(
        "aggregate.assign_object", model, relating_object=building, products=[storey]
    )

    # ── Bridge element (IfcBuildingElementProxy used for bridge in IFC4) ────
    element = ifcopenshell.api.run(
        "root.create_entity",
        model,
        ifc_class="IfcBuildingElementProxy",
        name=bridge_name,
    )
    ifcopenshell.api.run(
        "spatial.assign_container",
        model,
        relating_structure=storey,
        products=[element],
    )

    # ── Object placement: world origin + lateral offset + bridge rotation ───────
    #
    # Canonical bridge orientation (before rotation):
    #   +X = bridge transverse direction (width)
    #   +Y = bridge longitudinal direction (length / extrusion)
    #   +Z = vertical (height)
    #
    # Lateral offset: perpendicular to bridge axis = (-dir_y, dir_x) in XY plane.
    # To map canonical +Y → (dir_x, dir_y, 0):
    #   new X axis = (dir_y, -dir_x, 0)    [so that cross(Z, newX) = bridge direction]
    #   Verify: (0,0,1) x (dir_y, -dir_x, 0) = (dir_x, dir_y, 0) ✓
    place_x = origin_x + side_offset_m * (-dir_y)
    place_y = origin_y + side_offset_m * dir_x
    place_z = origin_z

    world_origin = model.createIfcCartesianPoint((place_x, place_y, place_z))
    placement_z = model.createIfcDirection((0.0, 0.0, 1.0))
    placement_x = model.createIfcDirection((dir_y, -dir_x, 0.0))
    element_axis = model.createIfcAxis2Placement3D(
        world_origin, placement_z, placement_x
    )
    element.ObjectPlacement = model.createIfcLocalPlacement(None, element_axis)

    # ── Skew geometry: road direction → abutment plane orientation ─────────────
    #
    # Road direction on the sheet (normalized unit vector):
    #   default → (1, 0)  [sheet horizontal]
    #   explicit → (cos(road_axis_angle_rad), sin(road_axis_angle_rad))
    #
    # Project that direction onto the sheet bridge axes. Placement may rotate
    # the solid into world coordinates afterwards; the shear number does not.
    #
    #   r_local_x = r · sheet transverse (dir_y, -dir_x)
    #   r_local_y = r · sheet longitudinal (dir_x, dir_y)
    #
    # The abutment plane normal in element local XY:
    #   n_abt = (0,0,1) x (r_local_x, r_local_y, 0) = (-r_local_y, r_local_x, 0)
    # This normal points "outside" the bridge at the start abutment.
    #
    # When r_local_x ≈ 0 (road parallel to bridge axis) the skew is degenerate;
    # clip planes still work, just with orthogonal abutment faces.

    if road_axis_angle_rad is not None:
        r_x = math.cos(road_axis_angle_rad)
        r_y = math.sin(road_axis_angle_rad)
    else:
        r_x, r_y = 1.0, 0.0  # default: horizontal road

    # Project the sheet road onto the sheet bridge axes:
    #   local X = (sheet_dir_y, -sheet_dir_x)
    #   local Y = (sheet_dir_x,  sheet_dir_y)
    r_local_x = r_x * sheet_dir_y - r_y * sheet_dir_x
    r_local_y = r_x * sheet_dir_x + r_y * sheet_dir_y

    # Shear rate: dy per dx at abutment faces (0 when bridge ⊥ road)
    shear_rate = r_local_y / r_local_x if abs(r_local_x) > _MIN_LENGTH_M else 0.0

    bridge_length = length_m

    # ── Shared geometry helpers ──────────────────────────────────────────────

    def _make_box_brep(
        pts: dict[str, tuple[float, float, float]],
    ) -> ifcopenshell.entity_instance:
        """Build an IfcFacetedBrep from a corner dict with keys A-H (CCW winding)."""
        ifc_pts = {k: model.createIfcCartesianPoint(v) for k, v in pts.items()}

        def _face(labels: list[str]) -> ifcopenshell.entity_instance:
            loop = model.createIfcPolyLoop([ifc_pts[lbl] for lbl in labels])
            bound = model.createIfcFaceOuterBound(loop, True)
            return model.createIfcFace([bound])

        shell = model.createIfcClosedShell(
            [
                _face(["A", "D", "C", "B"]),  # Boden   (outward normal: -Z)
                _face(["E", "F", "G", "H"]),  # Deckel  (outward normal: +Z)
                _face(["A", "E", "H", "D"]),  # Links   (outward normal: -X)
                _face(["B", "C", "G", "F"]),  # Rechts  (outward normal: +X)
                _face(["A", "B", "F", "E"]),  # Widerlager Start
                _face(["D", "H", "G", "C"]),  # Widerlager Ende
            ]
        )
        return model.createIfcFacetedBrep(shell)

    def _extrude_polygon_skewed_brep(
        poly: list[list[float]],
        length_ext: float | None = None,
        sr: float | None = None,
    ) -> ifcopenshell.entity_instance:
        """Extrude an arbitrary polygon with oblique abutment faces.

        poly:  [[x, z], ...] in element local metres, centred.
        length_ext: extrusion length (defaults to bridge length).
        sr:    shear rate dy/dx (defaults to shear_rate; pass 0.0 for straight cut).
        """
        length_use = length_ext if length_ext is not None else bridge_length
        sr_use = sr if sr is not None else shear_rate

        pts = list(poly)
        # Remove duplicate closing vertex if present
        if len(pts) > 1 and pts[0][0] == pts[-1][0] and pts[0][1] == pts[-1][1]:
            pts = pts[:-1]
        n = len(pts)

        # Ensure CCW in XZ viewed from +Y (shoelace signed area > 0)
        area2 = sum(
            pts[i][0] * pts[(i + 1) % n][1] - pts[(i + 1) % n][0] * pts[i][1]
            for i in range(n)
        )
        if area2 < 0:
            pts = list(reversed(pts))

        def mk(x: float, y: float, z: float) -> ifcopenshell.entity_instance:
            return model.createIfcCartesianPoint((float(x), float(y), float(z)))

        # Start ring: y = sr_use * x  (abutment plane at local Y ≈ 0)
        # End ring:   y = length_use + sr_use * x
        #             (abutment plane at local Y ≈ length_use)
        s_ring = [mk(p[0], sr_use * p[0], p[1]) for p in pts]
        e_ring = [mk(p[0], length_use + sr_use * p[0], p[1]) for p in pts]

        def face_from(ifc_pts_list: list) -> ifcopenshell.entity_instance:
            loop = model.createIfcPolyLoop(ifc_pts_list)
            bound = model.createIfcFaceOuterBound(loop, True)
            return model.createIfcFace([bound])

        faces = []
        # Start face: polygon is CCW from +Y → must reverse for outward normal from -Y
        faces.append(face_from(list(reversed(s_ring))))
        # End face: CCW from +Y = correct outward normal
        faces.append(face_from(list(e_ring)))
        # Side quads: one per edge, CCW viewed from outside
        for i in range(n):
            j = (i + 1) % n
            faces.append(face_from([s_ring[i], s_ring[j], e_ring[j], e_ring[i]]))

        shell = model.createIfcClosedShell(faces)
        return model.createIfcFacetedBrep(shell)

    # ── Bridge deck geometry ─────────────────────────────────────────────────

    if profile_points_m is not None:
        # Arbitrary polygon cross-section from partner data
        brep = _extrude_polygon_skewed_brep(profile_points_m)
        zs = [p[1] for p in profile_points_m]
        z_top = max(zs) if zs else profile_height_m / 2
        z_bot = min(zs) if zs else -profile_height_m / 2
    else:
        # Rectangle fallback
        half_w = profile_width_m / 2
        half_h = profile_height_m / 2
        s = half_w * shear_rate
        bridge_corners: dict[str, tuple[float, float, float]] = {
            "A": (-half_w, -s, -half_h),
            "B": (half_w, s, -half_h),
            "C": (half_w, bridge_length + s, -half_h),
            "D": (-half_w, bridge_length - s, -half_h),
            "E": (-half_w, -s, half_h),
            "F": (half_w, s, half_h),
            "G": (half_w, bridge_length + s, half_h),
            "H": (-half_w, bridge_length - s, half_h),
        }
        brep = _make_box_brep(bridge_corners)
        z_top = half_h
        z_bot = -half_h

    shape_rep = model.createIfcShapeRepresentation(body_context, "Body", "Brep", [brep])
    element.Representation = model.createIfcProductDefinitionShape(
        None, None, [shape_rep]
    )

    # ── Georeferencing property set ──────────────────────────────────────────
    # Attach world-coordinate origin and optional CRS label as IFC properties
    # so they appear in the element's attribute panel in BIM viewers.
    _oh = (
        model.by_type("IfcOwnerHistory")[0]
        if model.by_type("IfcOwnerHistory")
        else None
    )
    geo_props = [
        model.createIfcPropertySingleValue(
            "OriginX",
            None,
            model.createIfcLengthMeasure(float(origin_x)),
            None,
        ),
        model.createIfcPropertySingleValue(
            "OriginY",
            None,
            model.createIfcLengthMeasure(float(origin_y)),
            None,
        ),
        model.createIfcPropertySingleValue(
            "OriginZ",
            None,
            model.createIfcLengthMeasure(float(origin_z)),
            None,
        ),
    ]
    if crs:
        geo_props.append(
            model.createIfcPropertySingleValue(
                "KoordinatenSystem",
                None,
                model.createIfcLabel(str(crs)),
                None,
            )
        )
    pset = model.createIfcPropertySet(
        ifcopenshell.guid.new(),
        _oh,
        "Pset_Georeferenzierung_Startpunkt_Achse",
        None,
        geo_props,
    )
    model.createIfcRelDefinesByProperties(
        ifcopenshell.guid.new(),
        _oh,
        None,
        None,
        [element],
        pset,
    )

    # ── Cross-section indicator at bridge midpoint ───────────────────────────
    #
    # A thin (20 cm) straight extrusion of the cross-section polygon centred at
    # the bridge midpoint.  Serves as a visual reference for verifying dimensions.

    qs_thickness = 0.2  # 20 cm along bridge axis

    # Polygon for the indicator (same shape as bridge cross-section)
    if profile_points_m is not None:
        qs_poly = profile_points_m
    else:
        hw = profile_width_m / 2
        hh = profile_height_m / 2
        qs_poly = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]

    qs_element = ifcopenshell.api.run(
        "root.create_entity",
        model,
        ifc_class="IfcBuildingElementProxy",
        name=f"{bridge_name}_Querschnitt_Mitte",
    )
    ifcopenshell.api.run(
        "spatial.assign_container",
        model,
        relating_structure=storey,
        products=[qs_element],
    )

    # mid_x / mid_y computed below for axis sticks — pre-compute here
    qs_mid_x = place_x + dir_x * length_m / 2
    qs_mid_y = place_y + dir_y * length_m / 2
    # Place origin at midpoint - half thickness along bridge direction
    qs_origin_pt = model.createIfcCartesianPoint(
        (
            float(qs_mid_x - dir_x * qs_thickness / 2),
            float(qs_mid_y - dir_y * qs_thickness / 2),
            float(origin_z),
        )
    )
    qs_z_dir = model.createIfcDirection((0.0, 0.0, 1.0))
    qs_x_dir = model.createIfcDirection((dir_y, -dir_x, 0.0))  # same as bridge
    qs_axis = model.createIfcAxis2Placement3D(qs_origin_pt, qs_z_dir, qs_x_dir)
    qs_element.ObjectPlacement = model.createIfcLocalPlacement(None, qs_axis)

    # Straight (no-shear) extrusion of cross-section polygon
    qs_brep = _extrude_polygon_skewed_brep(qs_poly, length_ext=qs_thickness, sr=0.0)
    qs_shape_rep = model.createIfcShapeRepresentation(
        body_context, "Body", "Brep", [qs_brep]
    )
    qs_element.Representation = model.createIfcProductDefinitionShape(
        None, None, [qs_shape_rep]
    )

    # ── Road axis reference stick (IfcBuildingElementProxy, thin box) ─────────
    #
    # BIMvision does not render IfcAnnotation curve geometry, so we use a very
    # thin solid (10 cm x 10 cm cross-section) oriented along the road direction.
    # It extends 20 m beyond the bridge on each side and sits at bridge soffit
    # level so it is visually distinct from the deck.
    #
    # Placement: local +Y = road direction, local +X = perpendicular to road.

    road_extend = length_m / 2 + 20.0
    road_length = 2 * road_extend
    road_stick_w = 0.03  # 3 cm wide
    road_stick_h = 0.03  # 3 cm tall

    mid_x = place_x + dir_x * length_m / 2
    mid_y = place_y + dir_y * length_m / 2
    stick_start_x = mid_x - r_x * road_extend
    stick_start_y = mid_y - r_y * road_extend
    stick_start_z = origin_z + z_bot - road_stick_h  # just below bridge soffit

    road_element = ifcopenshell.api.run(
        "root.create_entity",
        model,
        ifc_class="IfcBuildingElementProxy",
        name=f"{bridge_name}_Strassenachse",
    )
    ifcopenshell.api.run(
        "spatial.assign_container",
        model,
        relating_structure=storey,
        products=[road_element],
    )

    # local X = (r_y, -r_x, 0)  →  local Y = ZxX = (r_x, r_y, 0) = road direction
    stick_origin = model.createIfcCartesianPoint(
        (stick_start_x, stick_start_y, stick_start_z)
    )
    stick_z = model.createIfcDirection((0.0, 0.0, 1.0))
    stick_x = model.createIfcDirection((r_y, -r_x, 0.0))
    stick_axis = model.createIfcAxis2Placement3D(stick_origin, stick_z, stick_x)
    road_element.ObjectPlacement = model.createIfcLocalPlacement(None, stick_axis)

    sw = road_stick_w / 2
    sh = road_stick_h
    road_stick_length = float(road_length)
    road_corners: dict[str, tuple[float, float, float]] = {
        "A": (-sw, 0.0, 0.0),
        "B": (sw, 0.0, 0.0),
        "C": (sw, road_stick_length, 0.0),
        "D": (-sw, road_stick_length, 0.0),
        "E": (-sw, 0.0, sh),
        "F": (sw, 0.0, sh),
        "G": (sw, road_stick_length, sh),
        "H": (-sw, road_stick_length, sh),
    }
    road_brep = _make_box_brep(road_corners)
    road_shape_rep = model.createIfcShapeRepresentation(
        body_context, "Body", "Brep", [road_brep]
    )
    road_element.Representation = model.createIfcProductDefinitionShape(
        None, None, [road_shape_rep]
    )

    # ── Bridge axis reference stick ──────────────────────────────────────────
    #
    # 3 cm x 3 cm stick along the bridge direction, centered at bridge midpoint,
    # extending 10 m beyond each abutment.

    bax_extend = length_m / 2 + 10.0
    axis_length = 2 * bax_extend
    bax_w = 0.03
    bax_h = 0.03

    bax_start_x = mid_x - dir_x * bax_extend
    bax_start_y = mid_y - dir_y * bax_extend
    bax_start_z = origin_z + z_top + 0.05  # 5 cm above bridge top

    bax_element = ifcopenshell.api.run(
        "root.create_entity",
        model,
        ifc_class="IfcBuildingElementProxy",
        name=f"{bridge_name}_Brueckenachse",
    )
    ifcopenshell.api.run(
        "spatial.assign_container",
        model,
        relating_structure=storey,
        products=[bax_element],
    )

    # local X = (dir_y, -dir_x, 0)  →  local Y = ZxX = (dir_x, dir_y, 0) = bridge dir
    bax_origin = model.createIfcCartesianPoint((bax_start_x, bax_start_y, bax_start_z))
    bax_z = model.createIfcDirection((0.0, 0.0, 1.0))
    bax_x = model.createIfcDirection((dir_y, -dir_x, 0.0))
    bax_axis = model.createIfcAxis2Placement3D(bax_origin, bax_z, bax_x)
    bax_element.ObjectPlacement = model.createIfcLocalPlacement(None, bax_axis)

    bw = bax_w / 2
    bh = bax_h
    axis_stick_length = float(axis_length)
    bax_corners: dict[str, tuple[float, float, float]] = {
        "A": (-bw, 0.0, 0.0),
        "B": (bw, 0.0, 0.0),
        "C": (bw, axis_stick_length, 0.0),
        "D": (-bw, axis_stick_length, 0.0),
        "E": (-bw, 0.0, bh),
        "F": (bw, 0.0, bh),
        "G": (bw, axis_stick_length, bh),
        "H": (-bw, axis_stick_length, bh),
    }
    bax_brep = _make_box_brep(bax_corners)
    bax_shape_rep = model.createIfcShapeRepresentation(
        body_context, "Body", "Brep", [bax_brep]
    )
    bax_element.Representation = model.createIfcProductDefinitionShape(
        None, None, [bax_shape_rep]
    )

    # ── Write to temp file and return bytes ──────────────────────────────────
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".ifc", delete=False) as tmp:
            tmp_path = tmp.name
        model.write(tmp_path)
        return Path(tmp_path).read_bytes()
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)
