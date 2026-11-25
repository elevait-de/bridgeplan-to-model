import { useEffect, useRef } from "react"
import * as THREE from "three"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"

/** Reference surface in deck-local coordinates, ready to overlay on the preview. */
export interface ReferenceOverlayData {
  /** Nine ordinates per triangle (non-indexed geometry). */
  positions: number[]
  /** One nearest-surface distance in metres per vertex. */
  deviations: number[]
  /** Row-major 4x4 transform to apply, or null to keep the true relative pose. */
  matrix: number[] | null
  /** Upper bound of the deviation colour ramp, in metres. */
  maxDeviationM: number
  /** Optional Bonsai-style indexed mesh attributes. */
  renderPositions?: number[]
  renderNormals?: number[]
  renderIndices?: number[]
}

export interface BridgeModelPreviewProps {
  lengthM: number
  profilePointsM: [number, number][]
  shearRate: number
  referenceOverlay?: ReferenceOverlayData | null
  /** Which solids to draw when a reference overlay is present. */
  visibility?: "both" | "generated" | "reference"
  /** Colour the reference by surface distance, or as a flat contrasting solid. */
  referenceColorMode?: "flat" | "deviation"
  /** Render the reference with scene lighting or a neutral unlit material. */
  referenceMaterialMode?: "lit" | "neutral"
  /** Reference mesh opacity from 0 (invisible) to 1 (opaque). */
  referenceOpacity?: number
}

interface CameraState {
  position: THREE.Vector3
  target: THREE.Vector3
  referenceFocus: THREE.Vector3 | null
  referenceMatrix: string | null
}

function scrollByWheel(element: HTMLElement, deltaY: number) {
  let node: HTMLElement | null = element.parentElement
  while (node) {
    const { overflowY } = getComputedStyle(node)
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      node.scrollHeight > node.clientHeight
    ) {
      node.scrollBy({ top: deltaY })
      return
    }
    node = node.parentElement
  }
  window.scrollBy({ top: deltaY })
}

/** Blue → amber → red ramp used for the deviation heat map. */
function deviationColor(ratio: number, target: THREE.Color): THREE.Color {
  const t = Math.min(Math.max(ratio, 0), 1)
  const low = new THREE.Color("#2563eb")
  const mid = new THREE.Color("#f59e0b")
  const high = new THREE.Color("#dc2626")
  return t < 0.5 ?
      target.copy(low).lerp(mid, t / 0.5)
    : target.copy(mid).lerp(high, (t - 0.5) / 0.5)
}

function createOverlayGeometry(
  overlay: ReferenceOverlayData,
  colorMode: "flat" | "deviation"
): { geometry: THREE.BufferGeometry; origin: THREE.Vector3 } {
  const usesIndexedMesh = Boolean(overlay.renderPositions && overlay.renderIndices)
  const positions = [...(overlay.renderPositions ?? overlay.positions)]
  const normals = overlay.renderNormals ? new Float32Array(overlay.renderNormals) : null
  if (overlay.matrix) {
    // Matrix4.set expects row-major arguments, matching the backend payload.
    const matrix = new THREE.Matrix4().set(
      ...(overlay.matrix as unknown as Parameters<THREE.Matrix4["set"]>)
    )
    const vertex = new THREE.Vector3()
    for (let index = 0; index < positions.length; index += 3) {
      vertex.set(positions[index], positions[index + 1], positions[index + 2])
      vertex.applyMatrix4(matrix)
      positions[index] = vertex.x
      positions[index + 1] = vertex.y
      positions[index + 2] = vertex.z
    }
    if (normals) {
      const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrix)
      const normal = new THREE.Vector3()
      for (let index = 0; index < normals.length; index += 3) {
        normal.set(normals[index], normals[index + 1], normals[index + 2])
        normal.applyMatrix3(normalMatrix).normalize()
        normals[index] = normal.x
        normals[index + 1] = normal.y
        normals[index + 2] = normal.z
      }
    }
  }

  const origin = new THREE.Vector3()
  for (let index = 0; index < positions.length; index += 3) {
    origin.x += positions[index]
    origin.y += positions[index + 1]
    origin.z += positions[index + 2]
  }
  origin.multiplyScalar(3 / positions.length)
  for (let index = 0; index < positions.length; index += 3) {
    positions[index] -= origin.x
    positions[index + 1] -= origin.y
    positions[index + 2] -= origin.z
  }

  const geometry = new THREE.BufferGeometry().setAttribute(
    "position",
    new THREE.Float32BufferAttribute(new Float32Array(positions), 3)
  )
  if (usesIndexedMesh && overlay.renderIndices) {
    geometry.setIndex(overlay.renderIndices)
    if (normals) {
      geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3))
    }
  }
  if (colorMode === "deviation") {
    const scale = Math.max(overlay.maxDeviationM, 1e-6)
    const colors = new Float32Array(positions.length)
    const color = new THREE.Color()
    overlay.deviations.forEach((deviation, vertexIndex) => {
      deviationColor(deviation / scale, color)
      colors[vertexIndex * 3] = color.r
      colors[vertexIndex * 3 + 1] = color.g
      colors[vertexIndex * 3 + 2] = color.b
    })
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3))
  }
  // Bonsai-style payloads supply one normal per connected planar face group. The
  // raw fallback derives a normal for each triangle.
  return { geometry, origin }
}

function normalizeProfile(profilePointsM: [number, number][]): [number, number][] {
  const points = [...profilePointsM]
  if (
    points.length > 1 &&
    points[0][0] === points[points.length - 1][0] &&
    points[0][1] === points[points.length - 1][1]
  ) {
    points.pop()
  }

  const area = points.reduce((sum, point, index) => {
    const next = points[(index + 1) % points.length]
    return sum + point[0] * next[1] - next[0] * point[1]
  }, 0)
  return area < 0 ? points.reverse() : points
}

function createDeckGeometry(
  profilePointsM: [number, number][],
  lengthM: number,
  shearRate: number
): THREE.BufferGeometry {
  const profile = normalizeProfile(profilePointsM)
  const contour = profile.map(([x, z]) => new THREE.Vector2(x, z))
  const capTriangles = THREE.ShapeUtils.triangulateShape(contour, [])
  const positions: number[] = []
  const indices: number[] = []
  const pointCount = profile.length

  for (const [x, z] of profile) positions.push(x, shearRate * x, z)
  for (const [x, z] of profile) positions.push(x, lengthM + shearRate * x, z)

  for (const [a, b, c] of capTriangles) {
    indices.push(c, b, a)
    indices.push(pointCount + a, pointCount + b, pointCount + c)
  }

  for (let index = 0; index < pointCount; index += 1) {
    const next = (index + 1) % pointCount
    indices.push(index, next, pointCount + next, index, pointCount + next, pointCount + index)
  }

  const geometry = new THREE.BufferGeometry()
    .setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
    .setIndex(indices)
  geometry.computeVertexNormals()
  return geometry
}

function createSectionOutline(profilePointsM: [number, number][], lengthM: number): THREE.LineLoop {
  const positions = normalizeProfile(profilePointsM).map(
    ([x, z]) => new THREE.Vector3(x, lengthM / 2, z)
  )
  const geometry = new THREE.BufferGeometry().setFromPoints(positions)
  return new THREE.LineLoop(geometry, new THREE.LineBasicMaterial({ color: "#facc15" }))
}

export function BridgeModelPreview({
  lengthM,
  profilePointsM,
  shearRate,
  referenceOverlay = null,
  visibility = "both",
  referenceColorMode = "flat",
  referenceMaterialMode = "lit",
  referenceOpacity = 0.7,
}: BridgeModelPreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const overlayMaterialRef = useRef<THREE.MeshStandardMaterial | THREE.MeshBasicMaterial | null>(
    null
  )
  const overlayEdgesMaterialRef = useRef<THREE.LineBasicMaterial | null>(null)
  const cameraStateRef = useRef<CameraState | null>(null)

  useEffect(() => {
    const opacity = Math.min(1, Math.max(0, referenceOpacity))
    const material = overlayMaterialRef.current
    if (material) {
      material.opacity = opacity
      material.transparent = opacity < 0.999
      // Keep depth writes even when translucent; otherwise every back-face of the
      // thin IFC slab shows through and the mesh looks shredded.
      material.depthWrite = true
      material.visible = opacity > 0.001
      material.needsUpdate = true
    }
    const edges = overlayEdgesMaterialRef.current
    if (edges) {
      edges.opacity = opacity
      edges.transparent = opacity < 0.999
      edges.visible = opacity > 0.001
      edges.needsUpdate = true
    }
  }, [referenceOpacity])

  useEffect(() => {
    const container = containerRef.current
    if (!container || !Number.isFinite(lengthM) || lengthM <= 0 || profilePointsM.length < 3) return

    const profile = normalizeProfile(profilePointsM)
    const xs = profile.map(([x]) => x)
    const zs = profile.map(([, z]) => z)
    const width = Math.max(...xs) - Math.min(...xs)
    const height = Math.max(...zs) - Math.min(...zs)
    const deckSize = Math.max(lengthM, width * 2, height * 8, 8)

    const showGenerated = !referenceOverlay || visibility !== "reference"
    const showReference = !!referenceOverlay && visibility !== "generated"
    const opacity = Math.min(1, Math.max(0, referenceOpacity))

    const overlay =
      referenceOverlay && referenceOverlay.positions.length >= 9 ?
        createOverlayGeometry(referenceOverlay, referenceColorMode)
      : null
    const overlayGeometry = overlay?.geometry ?? null
    const overlayOrigin = overlay?.origin ?? new THREE.Vector3()
    const referenceMatrix = referenceOverlay?.matrix?.join(",") ?? null
    overlayGeometry?.computeBoundingSphere()
    overlayGeometry?.computeBoundingBox()
    const overlayReach =
      showReference && overlayGeometry?.boundingSphere ?
        overlayGeometry.boundingSphere.center.length() + overlayGeometry.boundingSphere.radius
      : 0
    // A grossly mislocated reference must not blow up the framing; the deck stays
    // visible and the panel steers the user towards the aligned view instead.
    const sceneSize = Math.max(deckSize, Math.min(overlayReach, deckSize * 3))
    const scene = new THREE.Scene()
    scene.background = new THREE.Color("#f8fafc")

    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, sceneSize * 20)
    camera.up.set(0, 0, 1)
    camera.position.set(sceneSize * 0.85, -sceneSize * 0.95, sceneSize * 0.65)

    const renderer = new THREE.WebGLRenderer({ antialias: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.outputColorSpace = THREE.SRGBColorSpace
    container.appendChild(renderer.domElement)
    const preventMiddleMouseScroll = (event: MouseEvent) => {
      if (event.button === 1) event.preventDefault()
    }
    renderer.domElement.addEventListener("mousedown", preventMiddleMouseScroll)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.mouseButtons.LEFT = THREE.MOUSE.PAN
    controls.mouseButtons.MIDDLE = THREE.MOUSE.ROTATE
    // Let the page scroll with the wheel; zoom only with Ctrl/Cmd + wheel.
    controls.enableZoom = false
    controls.minDistance = Math.max(width, height, 1)
    controls.maxDistance = sceneSize * 6

    const dollyCamera = (deltaY: number) => {
      const offset = new THREE.Vector3().subVectors(camera.position, controls.target)
      const distance = offset.length()
      if (distance < 1e-6) return
      const factor = Math.pow(0.95, deltaY * 0.01)
      offset.setLength(
        THREE.MathUtils.clamp(distance * factor, controls.minDistance, controls.maxDistance)
      )
      camera.position.copy(controls.target).add(offset)
    }
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
        dollyCamera(event.deltaY)
        return
      }
      scrollByWheel(container, event.deltaY)
      event.preventDefault()
    }
    container.addEventListener("wheel", onWheel, { passive: false })

    scene.add(new THREE.HemisphereLight("#ffffff", "#dbeafe", 3))
    const keyLight = new THREE.DirectionalLight("#ffffff", 2.5)
    keyLight.position.set(sceneSize, -sceneSize, sceneSize)
    scene.add(keyLight)
    const fillLight = new THREE.DirectionalLight("#c7d2fe", 1.5)
    fillLight.position.set(-sceneSize, sceneSize, sceneSize * 0.5)
    scene.add(fillLight)

    const deckGroup = new THREE.Group()
    scene.add(deckGroup)

    const deckGeometry = createDeckGeometry(profile, lengthM, shearRate)
    const deck = new THREE.Mesh(
      deckGeometry,
      new THREE.MeshStandardMaterial({ color: "#6366f1", metalness: 0.02, roughness: 0.65 })
    )
    deckGroup.add(deck)

    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(deckGeometry),
      new THREE.LineBasicMaterial({ color: "#ffffff" })
    )
    deckGroup.add(edges)
    const sectionOutline = createSectionOutline(profile, lengthM)
    deckGroup.add(sectionOutline)

    const grid = new THREE.GridHelper(sceneSize * 2, 20, "#cbd5e1", "#e2e8f0")
    grid.rotation.x = Math.PI / 2
    grid.position.z = Math.min(...zs) - 0.15
    deckGroup.add(grid)
    deckGroup.visible = showGenerated

    let overlayMesh: THREE.Mesh | null = null
    let overlayEdges: THREE.LineSegments | null = null
    let overlayMaterial: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial | null = null
    if (showReference && overlayGeometry) {
      const useDeviationColors = referenceColorMode === "deviation"
      // Blender/Bonsai solid view uses flat per-face shading and does not draw
      // triangulation diagonals. Smooth normals + EdgesGeometry made the same
      // BREP look "knobby" and deformed.
      overlayMaterial =
        referenceMaterialMode === "neutral" ?
          new THREE.MeshBasicMaterial({
            color: useDeviationColors ? "#ffffff" : "#ea580c",
            vertexColors: useDeviationColors,
            transparent: opacity < 0.999,
            opacity,
            depthWrite: true,
            visible: opacity > 0.001,
            side: THREE.DoubleSide,
          })
        : new THREE.MeshStandardMaterial({
            color: useDeviationColors ? "#ffffff" : "#ea580c",
            vertexColors: useDeviationColors,
            flatShading: !overlayGeometry.getAttribute("normal"),
            transparent: opacity < 0.999,
            opacity,
            depthWrite: true,
            visible: opacity > 0.001,
            // IFC tessellation does not guarantee a consistent winding direction.
            // Render both faces so valid surface patches are not culled as "back" faces.
            side: THREE.DoubleSide,
            metalness: 0.0,
            roughness: 0.8,
          })
      overlayMaterialRef.current = overlayMaterial
      overlayMesh = new THREE.Mesh(overlayGeometry, overlayMaterial)
      overlayMesh.position.copy(overlayOrigin)
      scene.add(overlayMesh)
      if (useDeviationColors) {
        const edgeMaterial = new THREE.LineBasicMaterial({
          color: "#7c2d12",
          transparent: opacity < 0.999,
          opacity,
          visible: opacity > 0.001,
        })
        overlayEdgesMaterialRef.current = edgeMaterial
        overlayEdges = new THREE.LineSegments(
          new THREE.EdgesGeometry(overlayGeometry, 45),
          edgeMaterial
        )
        overlayEdges.position.copy(overlayOrigin)
        scene.add(overlayEdges)
      }
    }

    const referenceFocus =
      overlayGeometry?.boundingBox ?
        overlayGeometry.boundingBox.getCenter(new THREE.Vector3()).add(overlayOrigin)
      : null
    const previousCameraState = cameraStateRef.current
    if (previousCameraState) {
      camera.position.copy(previousCameraState.position)
      controls.target.copy(previousCameraState.target)
      if (
        referenceFocus &&
        previousCameraState.referenceFocus &&
        referenceMatrix !== previousCameraState.referenceMatrix
      ) {
        const translation = referenceFocus.clone().sub(previousCameraState.referenceFocus)
        camera.position.add(translation)
        controls.target.add(translation)
      }
    } else if (showReference && referenceFocus) {
      const size = overlayGeometry?.boundingBox?.getSize(new THREE.Vector3())
      const radius = Math.max(size?.x ?? 0, size?.y ?? 0, size?.z ?? 0, 1) * 0.85
      controls.target.copy(referenceFocus)
      camera.position.set(
        referenceFocus.x + radius * 0.75,
        referenceFocus.y - radius * 0.85,
        referenceFocus.z + radius * 1.35
      )
    } else {
      controls.target.set(0, lengthM / 2, 0)
    }

    const resize = () => {
      const { width: containerWidth, height: containerHeight } = container.getBoundingClientRect()
      if (!containerWidth || !containerHeight) return
      camera.aspect = containerWidth / containerHeight
      camera.updateProjectionMatrix()
      renderer.setSize(containerWidth, containerHeight, false)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(container)
    resize()

    let frameId = 0
    const render = () => {
      controls.update()
      renderer.render(scene, camera)
      frameId = requestAnimationFrame(render)
    }
    render()

    return () => {
      cameraStateRef.current = {
        position: camera.position.clone(),
        target: controls.target.clone(),
        referenceFocus: referenceFocus?.clone() ?? previousCameraState?.referenceFocus ?? null,
        referenceMatrix,
      }
      cancelAnimationFrame(frameId)
      observer.disconnect()
      controls.dispose()
      deckGeometry.dispose()
      edges.geometry.dispose()
      ;(edges.material as THREE.Material).dispose()
      sectionOutline.geometry.dispose()
      ;(sectionOutline.material as THREE.Material).dispose()
      overlayGeometry?.dispose()
      overlayMaterial?.dispose()
      if (overlayEdges) {
        overlayEdges.geometry.dispose()
        ;(overlayEdges.material as THREE.Material).dispose()
      }
      overlayMaterialRef.current = null
      overlayEdgesMaterialRef.current = null
      container.removeEventListener("wheel", onWheel)
      renderer.domElement.removeEventListener("mousedown", preventMiddleMouseScroll)
      renderer.dispose()
      renderer.domElement.remove()
    }
    // Opacity is applied live via overlayMaterialRef; omit it here to avoid
    // rebuilding the whole scene while dragging the slider.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    lengthM,
    profilePointsM,
    referenceColorMode,
    referenceMaterialMode,
    referenceOverlay,
    shearRate,
    visibility,
  ])

  return (
    <div
      ref={containerRef}
      aria-label="Interaktive 3D-Vorschau des Brückenmodells"
      className="aspect-square w-full overflow-hidden rounded-lg border border-indigo-200 bg-slate-50"
    />
  )
}
