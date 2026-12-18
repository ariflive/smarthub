import { useId, useRef, useState } from 'react'
import { Image as ImageIcon, Maximize2, X } from 'lucide-react'

export function ProductImagePreview({ url, localUrl, title }: { url: string | null; localUrl?: string; title: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const headingId = useId()
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const image = url && URL.canParse(url) ? new URL(url) : null
  const source = localUrl ?? (image?.protocol === 'https:' && !image.username && !image.password ? image.href : null)

  if (!source || failed) {
    return <span className="product-image-frame product-image-placeholder" role="img" aria-label="Product image unavailable">
      <ImageIcon size={26} aria-hidden="true" />
    </span>
  }

  return <>
    <button type="button" className="product-image-frame product-image-button" aria-label={`Preview image of ${title}`}
      aria-haspopup="dialog" onClick={() => {
        dialog.current?.showModal()
        setOpen(true)
      }}>
      <img src={source} width={116} height={116} alt="" loading="lazy" referrerPolicy="no-referrer"
        onError={() => setFailed(true)} />
      <span className="product-image-zoom"><Maximize2 size={14} aria-hidden="true" /></span>
    </button>
    <dialog ref={dialog} className="product-image-dialog" aria-labelledby={headingId}
      onClose={() => setOpen(false)} onClick={event => {
        if (event.target === event.currentTarget) event.currentTarget.close()
      }}>
      <div className="product-image-dialog-content">
        <header>
          <h2 id={headingId}>{title}</h2>
          <button type="button" className="control" aria-label="Close image preview" onClick={() => dialog.current?.close()}>
            <X size={20} aria-hidden="true" />
          </button>
        </header>
        {open && <img src={source} alt={title} referrerPolicy="no-referrer" />}
      </div>
    </dialog>
  </>
}
