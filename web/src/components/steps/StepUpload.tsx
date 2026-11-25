import { useCallback, useRef, useState } from "react"
import { useDropzone } from "react-dropzone"
import {
  AlertCircle,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  FileImage,
  Loader2,
  Upload,
} from "lucide-react"
import * as pdfjsLib from "pdfjs-dist"

import { renderPdfOverviewPage } from "../../utils/pdfRenderer"

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.mjs",
  import.meta.url
).href

export interface LoadedPdfState {
  doc: pdfjsLib.PDFDocumentProxy
  pageNumber: number
  pageCount: number
  fileName: string
  baseScale: number
}

interface StepUploadProps {
  currentImageUrl: string | null
  currentImageName: string | null
  currentPdfState?: LoadedPdfState | null
  onImageLoaded: (
    url: string,
    name: string,
    dimensions: { width: number; height: number },
    pdfState?: LoadedPdfState | null
  ) => void
  onNext: () => void
}

type LoadingState = "idle" | "loading" | "uploading" | "converting" | "rendering"

export function StepUpload({
  currentImageUrl,
  currentImageName,
  currentPdfState = null,
  onImageLoaded,
  onNext,
}: StepUploadProps) {
  const [loadingState, setLoadingState] = useState<LoadingState>("idle")
  const [loadingProgress, setLoadingProgress] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(
    currentPdfState?.doc ?? null
  )
  const [pdfPageCount, setPdfPageCount] = useState(currentPdfState?.pageCount ?? 0)
  const [currentPdfPage, setCurrentPdfPage] = useState(currentPdfState?.pageNumber ?? 1)
  const currentFileNameRef = useRef<string | null>(currentPdfState?.fileName ?? null)

  const renderPdfPage = useCallback(
    async (doc: pdfjsLib.PDFDocumentProxy, pageNum: number, fileName: string) => {
      setLoadingState("rendering")
      setLoadingProgress(null)
      try {
        const { blob, dimensions, baseScale } = await renderPdfOverviewPage(doc, pageNum)
        const url = URL.createObjectURL(blob)
        onImageLoaded(url, `${fileName} (Seite ${pageNum})`, dimensions, {
          doc,
          pageNumber: pageNum,
          pageCount: doc.numPages,
          fileName,
          baseScale,
        })
      } finally {
        setLoadingState("idle")
        setLoadingProgress(null)
      }
    },
    [onImageLoaded]
  )

  const handleFile = useCallback(
    async (file: File) => {
      setError(null)
      setLoadingProgress(0)
      currentFileNameRef.current = file.name
      const ext = file.name.split(".").pop()?.toLowerCase() ?? ""

      if (ext === "pdf") {
        setLoadingState("loading")
        try {
          const arrayBuffer = await file.arrayBuffer()
          const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer })
          loadingTask.onProgress = ({ loaded, total }: { loaded: number; total: number }) => {
            if (total > 0) setLoadingProgress(Math.round((loaded / total) * 100))
          }
          const doc = await loadingTask.promise
          setPdfDoc(doc)
          setPdfPageCount(doc.numPages)
          setCurrentPdfPage(1)
          await renderPdfPage(doc, 1, file.name)
        } catch (err) {
          setError(`PDF konnte nicht geladen werden: ${String(err)}`)
          setLoadingState("idle")
          setLoadingProgress(null)
        }
        return
      }

      if (ext === "tif" || ext === "tiff") {
        setLoadingState("uploading")
        try {
          const formData = new FormData()
          formData.append("file", file)
          const blob = await new Promise<Blob>((resolve, reject) => {
            const request = new XMLHttpRequest()
            request.open("POST", "/api/convert")
            request.responseType = "blob"
            request.upload.onprogress = (event) => {
              if (event.lengthComputable) {
                setLoadingProgress(Math.round((event.loaded / event.total) * 100))
              }
            }
            request.upload.onload = () => {
              setLoadingState("converting")
              setLoadingProgress(null)
            }
            request.onload = () => {
              if (request.status >= 200 && request.status < 300) {
                resolve(request.response)
              } else {
                reject(new Error(`Server-Fehler: ${request.status}`))
              }
            }
            request.onerror = () =>
              reject(new Error("Netzwerkfehler beim Hochladen der TIF-Datei."))
            request.send(formData)
          })
          setLoadingState("loading")
          setLoadingProgress(null)
          const url = URL.createObjectURL(blob)
          const img = new Image()
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve()
            img.onerror = reject
            img.src = url
          })
          onImageLoaded(
            url,
            file.name,
            { width: img.naturalWidth, height: img.naturalHeight },
            null
          )
        } catch (err) {
          setError(`TIF-Konvertierung fehlgeschlagen: ${String(err)}`)
        } finally {
          setLoadingState("idle")
          setLoadingProgress(null)
        }
        return
      }

      // PNG / JPG / other browser-native formats
      setLoadingState("loading")
      setLoadingProgress(null)
      const url = URL.createObjectURL(file)
      const img = new Image()
      img.onload = () => {
        onImageLoaded(url, file.name, { width: img.naturalWidth, height: img.naturalHeight }, null)
        setLoadingState("idle")
        setLoadingProgress(null)
      }
      img.onerror = () => {
        URL.revokeObjectURL(url)
        setError("Bild konnte nicht geladen werden.")
        setLoadingState("idle")
        setLoadingProgress(null)
      }
      img.src = url
    },
    [onImageLoaded, renderPdfPage]
  )

  const onDrop = useCallback(
    (acceptedFiles: File[]) => {
      if (acceptedFiles.length > 0) {
        setPdfDoc(null)
        setPdfPageCount(0)
        handleFile(acceptedFiles[0])
      }
    },
    [handleFile]
  )

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      "image/*": [".png", ".jpg", ".jpeg", ".bmp", ".webp"],
      "image/tiff": [".tif", ".tiff"],
      "application/pdf": [".pdf"],
    },
    multiple: false,
  })

  const handlePageChange = useCallback(
    async (newPage: number) => {
      const fileName = currentFileNameRef.current
      if (!pdfDoc || !fileName) return
      const clampedPage = Math.max(1, Math.min(pdfPageCount, newPage))
      setCurrentPdfPage(clampedPage)
      await renderPdfPage(pdfDoc, clampedPage, fileName)
    },
    [pdfDoc, pdfPageCount, renderPdfPage]
  )

  const isLoading = loadingState !== "idle"
  const loadingLabel =
    loadingState === "loading" ? "Bild wird geladen…"
    : loadingState === "uploading" ? "Datei wird hochgeladen…"
    : loadingState === "converting" ? "Datei wird verarbeitet…"
    : loadingState === "rendering" ? "PDF wird gerendert…"
    : ""

  return (
    <div className="flex flex-col items-center justify-center h-full p-8 gap-6">
      <div className="atelier-workbench w-full max-w-2xl p-8">
        <div className="mb-5 border-l-4 border-[#a96f5b] pl-4">
          <h2 className="text-xl font-semibold text-[#1d2b36] mb-1">Schritt 1: Plan laden</h2>
          <p className="text-sm text-[#53606a]">
            Unterstützte Formate: PNG, JPG, PDF (mit Seitenauswahl), TIF/TIFF
          </p>
        </div>

        {/* Dropzone */}
        <div
          {...getRootProps()}
          className={[
            "atelier-dropzone border-2 border-dashed rounded-sm p-10 text-center cursor-pointer transition-colors",
            isDragActive ? "border-[#1d6278] bg-[#d5edf3] shadow-inner shadow-[#add8e3]" : "",
            isLoading ? "pointer-events-none opacity-60" : "",
          ].join(" ")}
        >
          <input {...getInputProps()} />
          <div className="flex flex-col items-center gap-3">
            {isLoading ?
              <Loader2 className="w-10 h-10 text-[#28798f] animate-spin" />
            : <Upload className="w-10 h-10 text-[#28798f]" />}
            <p className="text-[#273e4a] font-medium">
              {isLoading ?
                loadingLabel
              : isDragActive ?
                "Datei hier ablegen…"
              : "Datei hier ablegen oder klicken zum Auswählen"}
            </p>
          </div>
        </div>

        {isLoading && (
          <div className="mt-4" aria-live="polite">
            <div
              role="progressbar"
              aria-label={loadingLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              {...(loadingProgress !== null ? { "aria-valuenow": loadingProgress } : {})}
              className="h-2 overflow-hidden rounded-full bg-[#d5edf3]"
            >
              <div
                className={[
                  "h-full bg-[#28798f] transition-all duration-200",
                  loadingProgress === null ? "w-2/5 animate-pulse" : "",
                ].join(" ")}
                style={loadingProgress === null ? undefined : { width: `${loadingProgress}%` }}
              />
            </div>
            <p className="mt-2 text-center text-xs text-[#53606a]">
              {loadingProgress === null ? "Bitte warten…" : `${loadingProgress}%`}
            </p>
          </div>
        )}

        {/* Error */}
        {error && (
          <div className="mt-4 flex items-start gap-2 p-3 bg-[#fae5de] border border-[#d38b76] rounded-sm text-[#8e3526] text-sm">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* PDF page selector */}
        {pdfDoc && pdfPageCount > 1 && (
          <div className="mt-4 flex items-center justify-center gap-3 p-3 bg-[#fff4d9] border border-[#efd091] rounded-sm">
            <span className="text-sm text-[#875e17] font-medium">
              Seite {currentPdfPage} von {pdfPageCount}
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => handlePageChange(currentPdfPage - 1)}
                disabled={currentPdfPage <= 1 || isLoading}
                className="btn-secondary p-1 disabled:opacity-40"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                onClick={() => handlePageChange(currentPdfPage + 1)}
                disabled={currentPdfPage >= pdfPageCount || isLoading}
                className="btn-secondary p-1 disabled:opacity-40"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* Loaded file indicator + proceed button */}
        {currentImageUrl && !isLoading && (
          <div className="mt-5 flex items-center justify-between p-4 bg-[#ebf5ed] border border-[#c2dfc8] rounded-sm">
            <div className="flex items-center gap-2 text-[#356c47] min-w-0">
              <FileImage className="w-5 h-5 shrink-0" />
              <span className="text-sm font-medium truncate">{currentImageName}</span>
            </div>
            <button onClick={onNext} className="btn-primary flex items-center gap-2 shrink-0 ml-4">
              Weiter
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
