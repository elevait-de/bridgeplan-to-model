/**
 * A 2D point in image pixel space with vector operations.
 *
 * Immutable: all operations return new Point instances.
 */
export class Point {
  constructor(
    public readonly x: number,
    public readonly y: number
  ) {}

  /**
   * Create a point from a coordinate tuple.
   */
  static fromTuple(coords: [number, number]): Point {
    return new Point(coords[0], coords[1])
  }

  /**
   * Convert to coordinate tuple.
   */
  toTuple(): [number, number] {
    return [this.x, this.y]
  }

  /**
   * Add another point (vector addition).
   */
  add(other: Point): Point {
    return new Point(this.x + other.x, this.y + other.y)
  }

  /**
   * Subtract another point (vector subtraction).
   */
  sub(other: Point): Point {
    return new Point(this.x - other.x, this.y - other.y)
  }

  /**
   * Multiply by a scalar.
   */
  scale(factor: number): Point {
    return new Point(this.x * factor, this.y * factor)
  }

  /**
   * Divide by a scalar.
   */
  divide(divisor: number): Point {
    if (divisor === 0) throw new Error("Division by zero")
    return new Point(this.x / divisor, this.y / divisor)
  }

  /**
   * Negate the point.
   */
  neg(): Point {
    return new Point(-this.x, -this.y)
  }

  /**
   * Calculate the Euclidean norm (length).
   */
  norm(): number {
    return Math.sqrt(this.dot(this))
  }

  /**
   * Calculate the dot product with another point.
   */
  dot(other: Point): number {
    return this.x * other.x + this.y * other.y
  }

  /**
   * Calculate the distance to another point.
   */
  distanceTo(other: Point): number {
    return this.sub(other).norm()
  }

  /**
   * Check if this point is close to another within a tolerance.
   */
  isCloseTo(other: Point, tolerance: number): boolean {
    return Math.abs(this.x - other.x) <= tolerance && Math.abs(this.y - other.y) <= tolerance
  }

  /**
   * Linearly interpolate between this point and another.
   * @param other The target point
   * @param t Interpolation parameter (0 = this, 1 = other)
   */
  lerp(other: Point, t: number): Point {
    return this.scale(1 - t).add(other.scale(t))
  }

  /**
   * Reflect this point through a center point.
   * Returns the point such that center is the midpoint between this and the result.
   * Used for maintaining smooth (collinear) handles.
   */
  reflectThrough(center: Point): Point {
    return center.scale(2).sub(this)
  }

  /**
   * Normalize to unit length.
   */
  normalize(): Point {
    const n = this.norm()
    if (n === 0) throw new Error("Cannot normalize zero-length vector")
    return this.divide(n)
  }

  /**
   * Check equality with another point.
   */
  equals(other: Point): boolean {
    return this.x === other.x && this.y === other.y
  }

  /**
   * String representation.
   */
  toString(): string {
    return `Point(${this.x}, ${this.y})`
  }
}

/** True when two image points are close enough to be the same placement. */
export function pointsNearlyEqual(
  live: { x: number; y: number } | null,
  saved: { x: number; y: number } | null | undefined
): boolean {
  if (!live || !saved) return false
  return Math.hypot(live.x - saved.x, live.y - saved.y) < 0.5
}
