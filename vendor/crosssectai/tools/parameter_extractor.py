import math
from collections.abc import Sequence

import numpy as np
from scipy.optimize import dual_annealing, minimize
from shapely import Polygon

from tools.ink_matching import sample_polygon_boundary

_INVALID_CANDIDATE_LOSS = 1_000_000.0


class ParameterExtractor:
    """
    Extracts geometric parameters by optimizing a loss function
    that considers three fundamental aspects of bounding box alignment:
    overlap area, distance between box centers, and aspect ratio consistency.

    Args:
        weight_overlap (float): Weight for the IoU-based overlap area term.
        weight_distance (float): Weight for the DIoU-based center distance term.
        weight_aspect_ratio (float): Weight for the CIoU-based aspect ratio term.
    """

    def __init__(
        self,
        weight_overlap: float,
        weight_distance: float,
        weight_aspect_ratio: float,
        *,
        boundary_samples: int = 128,
        ink_loss_weight: float = 1.0,
        ciou_regularization_weight: float = 0.0,
        symmetric_loss_weight: float = 1.0,
        truncation_distance: float = 30.0,
    ):
        self.w_overlap = weight_overlap
        self.w_distance = weight_distance
        self.w_aspect_ratio = weight_aspect_ratio
        self.boundary_samples = boundary_samples
        self.ink_loss_weight = ink_loss_weight
        self.ciou_regularization_weight = ciou_regularization_weight
        self.symmetric_loss_weight = symmetric_loss_weight
        self.truncation_distance = truncation_distance
        self.ink_distance_map: np.ndarray | None = None
        self.observed_contour_points: np.ndarray | None = None

    def ciou_loss(self, params: Sequence[float], template):
        """
        Compute the combined geometric CIoU loss between the reference polygon and a candidate polygon.

        The loss function integrates three geometric components:
        1. IoU-based overlap loss (area similarity)
        2. Centroid distance loss (center alignment)
        3. Aspect ratio loss (shape similarity)

        Args:
            params (Sequence[float]): Parameter vector used to generate the candidate polygon.
            template: Template object with a `make_polygon_from_params` method.

        Returns
        -------
            float: Combined geometric loss value.
        """
        candidate_polygon = template.make_polygon_from_params(params)
        if (
            candidate_polygon.is_empty
            or not candidate_polygon.is_valid
            or candidate_polygon.area <= 0
        ):
            return _INVALID_CANDIDATE_LOSS
        reference_polygon = self.reference_polygon

        overlap_loss = self.iou_loss(reference_polygon, candidate_polygon)
        centroid_loss = self.centroid_alignment_loss(
            reference_polygon, candidate_polygon
        )
        aspect_loss = self.aspect_ratio_loss(reference_polygon, candidate_polygon)

        total_loss = (
            self.w_overlap * overlap_loss
            + self.w_distance * centroid_loss
            + self.w_aspect_ratio * aspect_loss
        )

        return total_loss

    def boundary_to_ink_loss(self, params: Sequence[float], template) -> float:
        """Measure normalized template-boundary distance to the drawing ink map."""
        if self.ink_distance_map is None:
            raise RuntimeError(
                "No ink distance map is configured for boundary fitting."
            )
        candidate_polygon = template.make_polygon_from_params(params)
        if (
            candidate_polygon.is_empty
            or not candidate_polygon.is_valid
            or candidate_polygon.area <= 0
        ):
            return _INVALID_CANDIDATE_LOSS
        try:
            samples = sample_polygon_boundary(candidate_polygon, self.boundary_samples)
        except ValueError:
            return _INVALID_CANDIDATE_LOSS

        height, width = self.ink_distance_map.shape
        max_distance = math.hypot(width, height)
        x_coords, y_coords = samples[:, 0], samples[:, 1]
        inside = (
            (x_coords >= 0) & (x_coords < width) & (y_coords >= 0) & (y_coords < height)
        )
        clipped_x = np.clip(np.rint(x_coords).astype(int), 0, width - 1)
        clipped_y = np.clip(np.rint(y_coords).astype(int), 0, height - 1)
        distances = (
            np.minimum(
                self.ink_distance_map[clipped_y, clipped_x],
                self.truncation_distance,
            )
            / max_distance
        )
        outside_penalty = np.count_nonzero(~inside) / len(samples)
        return float(distances.mean() + outside_penalty)

    def observed_to_template_loss(self, params: Sequence[float], template) -> float:
        """Measure robust observed-contour distance to candidate boundary segments."""
        if self.observed_contour_points is None:
            return 0.0
        candidate = template.make_polygon_from_params(params)
        coordinates = np.asarray(candidate.exterior.coords[:-1], dtype=np.float64)
        next_coordinates = np.roll(coordinates, -1, axis=0)
        segments = next_coordinates - coordinates
        lengths_squared = np.einsum("ij,ij->i", segments, segments)
        offsets = self.observed_contour_points[:, None, :] - coordinates[None, :, :]
        projections = np.einsum("pij,ij->pi", offsets, segments)
        fractions = np.clip(projections / lengths_squared, 0.0, 1.0)
        closest = coordinates[None, :, :] + fractions[:, :, None] * segments[None, :, :]
        distances = np.linalg.norm(
            self.observed_contour_points[:, None, :] - closest,
            axis=2,
        )
        return float(np.minimum(distances.min(axis=1), self.truncation_distance).mean())

    def objective_loss(self, params: Sequence[float], template) -> float:
        """Return the configured ink-first objective with optional CIoU regularization."""
        if self.ink_distance_map is None:
            return self.ciou_loss(params, template)
        loss = self.ink_loss_weight * self.boundary_to_ink_loss(params, template)
        loss += (
            self.symmetric_loss_weight
            * self.observed_to_template_loss(params, template)
            / math.hypot(*self.ink_distance_map.shape)
        )
        if self.ciou_regularization_weight:
            loss += self.ciou_regularization_weight * self.ciou_loss(params, template)
        return loss

    def iou_loss(self, reference_polygon: Polygon, candidate_polygon: Polygon):
        """
        Compute the IoU-based loss between the reference and candidate polygons.

        Args:
            reference_polygon (Polygon): The ground truth or target polygon.
            candidate_polygon (Polygon): The polygon generated from the current parameter estimate.

        Returns
        -------
            float: IoU loss value in the range [0, 1], where 0 indicates perfect overlap.
        """
        intersection = reference_polygon.intersection(candidate_polygon).area
        union = reference_polygon.union(candidate_polygon).area

        return 1 - intersection / (union + 1e-10)

    def centroid_alignment_loss(
        self, reference_polygon: Polygon, candidate_polygon: Polygon
    ):
        """
        Compute the centroid alignment loss between the reference and candidate polygons.

        Args:
            reference_polygon (Polygon): The ground truth or target polygon.
            candidate_polygon (Polygon): The polygon generated from the current parameter estimate.

        Returns
        -------
            float: Normalized centroid alignment loss (non-negative), where 0 indicates perfect centroid alignment.
        """
        x_ref, y_ref = reference_polygon.centroid.coords[0]
        x_cand, y_cand = candidate_polygon.centroid.coords[0]

        # Compute squared centroid distance
        squared_distance = (x_ref - x_cand) ** 2 + (y_ref - y_cand) ** 2

        # Get bounding box corners
        minx_ref, miny_ref, maxx_ref, maxy_ref = reference_polygon.bounds
        minx_cand, miny_cand, maxx_cand, maxy_cand = candidate_polygon.bounds

        # Compute squared diagonal length of enclosing box
        min_x = min(minx_ref, minx_cand)
        max_x = max(maxx_ref, maxx_cand)
        min_y = min(miny_ref, miny_cand)
        max_y = max(maxy_ref, maxy_cand)

        enclosing_diag_squared = (max_x - min_x) ** 2 + (max_y - min_y) ** 2 + 1e-10

        return squared_distance / enclosing_diag_squared

    def aspect_ratio_loss(self, reference_polygon: Polygon, candidate_polygon: Polygon):
        """
        Compute the aspect ratio loss between the reference and candidate polygons.

        Args:
            reference_polygon (Polygon): The ground truth or target polygon.
            candidate_polygon (Polygon): The polygon generated from the current parameter estimate.

        Returns
        -------
            float: Squared difference in aspect ratios (non-negative), where 0 indicates identical shape proportions.
        """
        iou = 1 - self.iou_loss(reference_polygon, candidate_polygon)
        if iou < 0.5:
            return 0.0

        # Get bounds
        minx_ref, miny_ref, maxx_ref, maxy_ref = reference_polygon.bounds
        minx_cand, miny_cand, maxx_cand, maxy_cand = candidate_polygon.bounds

        # Compute width and height for both polygons
        width_ref = maxx_ref - minx_ref
        height_ref = maxy_ref - miny_ref

        width_cand = maxx_cand - minx_cand
        height_cand = maxy_cand - miny_cand

        # Aspect ratio difference term
        angle_diff = math.atan2(width_ref, height_ref) - math.atan2(
            width_cand, height_cand
        )
        v = (4 / math.pi**2) * (angle_diff**2)

        alpha = v / (1 - iou + v + 1e-10)
        return alpha * v

    def optimize(
        self,
        template,
        reference_polygon: Polygon,
        *,
        ink_distance_map: np.ndarray | None = None,
        observed_contour_points: np.ndarray | None = None,
        record_iterations: bool = False,
        **kwargs,
    ):
        """
        Optimize template parameters to best fit a given reference polygon.
        The method performs bounded local optimization from contour-derived estimates.

        Args:
            template: Parametric cross-section template with a method
                `make_polygon_from_params(params: Sequence[float])`.
            reference_polygon (Polygon): Target polygon to fit the template to.
            track_history (bool): If True, returns all evaluated parameter vectors
                along with their associated loss values.

        Returns
        -------
            Sequence[float]: Optimal parameter vector.
            If `track_history` is True, also returns a list of all iterations as
            lists (parameter_vector, loss_value).
        """
        self.reference_polygon = reference_polygon
        self.ink_distance_map = ink_distance_map
        self.observed_contour_points = observed_contour_points

        initial_parameters = template.estimate_initial_parameters_simple(
            reference_polygon
        )
        initial_bounds = template.create_bounds(initial_parameters)

        iterations: list[list[object]] = []

        def callback(x) -> None:
            if record_iterations:
                iterations.append([x.tolist(), self.objective_loss(x, template)])

        coarse_result = dual_annealing(
            func=self.objective_loss,
            bounds=initial_bounds,
            args=(template,),
            maxiter=kwargs.get("global_maxiter", 30),
            no_local_search=True,
            seed=kwargs.get("seed", 7),
            x0=initial_parameters,
        )
        results = minimize(
            fun=self.objective_loss,
            x0=coarse_result.x,
            args=(template,),
            bounds=initial_bounds,
            method="Powell",
            callback=callback,
            options={"maxiter": kwargs.get("maxiter", 150)},
        )

        if record_iterations:
            return results.x, iterations

        return results.x
