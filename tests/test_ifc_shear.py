"""The abutment cut follows the sheet axes, not the georeferenced heading."""

import math
import re

import pytest

from plan_labeler.ifc_generator import generate_bridge_ifc

# Half of the 4 m test profile. The start-face corners sit at this local x.
_CORNER_X_M = 2.0
_CORNER_TOL_M = 1e-6


def _start_face_shear(ifc: bytes) -> float:
    """Return dy/dx of the start abutment in the solid's local coordinates."""
    points = re.findall(r"IFCCARTESIANPOINT\(\(([^)]*)\)\)", ifc.decode())
    for raw in points:
        x_text, y_text, _z_text = raw.split(",")
        x = float(x_text)
        y = float(y_text)
        if abs(abs(x) - _CORNER_X_M) < _CORNER_TOL_M and abs(y) > _CORNER_TOL_M:
            return y / x
    msg = "start abutment corner not found"
    raise AssertionError(msg)


def test_georeferencing_does_not_change_the_sheet_skew() -> None:
    """A 70° sheet axis over a horizontal street stays a 20° cut in world."""
    beta = math.radians(70)
    theta = math.radians(130)
    sheet = (math.cos(beta), math.sin(beta))
    world_dir = (
        math.cos(theta) * sheet[0] - math.sin(theta) * sheet[1],
        math.sin(theta) * sheet[0] + math.cos(theta) * sheet[1],
    )
    pixels = ((0.0, 0.0), (100 * math.cos(beta), -100 * math.sin(beta)))
    plain = generate_bridge_ifc(
        point1=pixels[0],
        point2=pixels[1],
        px_per_meter=10.0,
        bridge_name="sheet",
        profile_width_m=4.0,
        profile_height_m=1.0,
    )
    origin = (500_000.0, 5_700_000.0)
    placed = generate_bridge_ifc(
        point1=pixels[0],
        point2=pixels[1],
        px_per_meter=10.0,
        bridge_name="world",
        profile_width_m=4.0,
        profile_height_m=1.0,
        world_point1=origin,
        world_point2=(
            origin[0] + 10 * world_dir[0],
            origin[1] + 10 * world_dir[1],
        ),
    )

    expected = math.tan(math.radians(20))
    assert _start_face_shear(plain) == pytest.approx(expected, abs=1e-9)
    assert _start_face_shear(placed) == pytest.approx(expected, abs=1e-9)
