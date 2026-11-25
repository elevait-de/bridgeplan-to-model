import type { BridgePlanSession } from "../types/workflow"

const SESSION_VERSION = 1

export interface PortableSession {
  session: BridgePlanSession
  image: Blob
}

type SaveFilePicker = (options: {
  suggestedName: string
  types: Array<{ description: string; accept: Record<string, string[]> }>
}) => Promise<FileSystemFileHandle>

function getSaveFilePicker(): SaveFilePicker | undefined {
  return (window as Window & { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker
}

function sessionFilename(session: BridgePlanSession): string {
  return `${session.imageName.replace(/\.[^.]+$/, "") || "bridgeplan"}.bridgeplan`
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

export async function imageUrlToBlob(imageUrl: string): Promise<Blob> {
  const response = await fetch(imageUrl)
  if (!response.ok) throw new Error("Planbild konnte nicht gespeichert werden.")
  return response.blob()
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error)
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(blob)
  })
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [header, encoded] = dataUrl.split(",", 2)
  if (!header || !encoded) throw new Error("Das Planbild in der Sitzung ist ungültig.")
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  const mimeType = header.match(/^data:(.*?);base64$/)?.[1] ?? "image/png"
  return new Blob([bytes], { type: mimeType })
}

export async function saveSession(
  session: BridgePlanSession,
  getImage: () => Promise<Blob>
): Promise<"saved" | "cancelled"> {
  const showSaveFilePicker = getSaveFilePicker()
  const portableSession: BridgePlanSession = {
    ...session,
    imageDataUrl: await blobToDataUrl(await getImage()),
  }
  const blob = new Blob([JSON.stringify(portableSession, null, 2)], {
    type: "application/x-bridgeplan+json",
  })
  const filename = sessionFilename(session)
  if (!showSaveFilePicker) {
    downloadBlob(blob, filename)
    return "saved"
  }

  let fileHandle: FileSystemFileHandle
  try {
    fileHandle = await showSaveFilePicker({
      suggestedName: filename,
      types: [
        {
          description: "BridgePlan-Sitzung",
          accept: { "application/x-bridgeplan+json": [".bridgeplan"] },
        },
      ],
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return "cancelled"
    throw error
  }

  const writable = await fileHandle.createWritable()
  await writable.write(blob)
  await writable.close()
  return "saved"
}

export async function loadPortableSession(file: File): Promise<PortableSession> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await file.text())
  } catch {
    throw new Error("Die Sitzungsdatei ist kein gültiges JSON.")
  }
  if (!isBridgePlanSession(parsed) || !parsed.imageDataUrl) {
    throw new Error("Die Sitzungsdatei ist ungültig oder enthält kein Planbild.")
  }
  const { imageDataUrl, ...session } = parsed
  return { session, image: dataUrlToBlob(imageDataUrl) }
}

function isBridgePlanSession(value: unknown): value is BridgePlanSession {
  if (!value || typeof value !== "object") return false
  const session = value as Partial<BridgePlanSession>
  return (
    session.version === SESSION_VERSION &&
    typeof session.imageName === "string" &&
    typeof session.currentStep === "number" &&
    typeof session.completedUpTo === "number" &&
    !!session.imageDimensions &&
    typeof session.imageDimensions.width === "number" &&
    typeof session.imageDimensions.height === "number"
  )
}
