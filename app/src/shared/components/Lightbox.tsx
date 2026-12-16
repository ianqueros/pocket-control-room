import { useEffect, useRef } from "react";
import { Button } from "./ui/button";

export type LightboxImage = { src: string; alt: string };

/** Shows one image at full size in a modal dialog. Escape, Close or a tap beside the image closes it. */
export function Lightbox({ image, onClose }: { image: LightboxImage | null; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (image) dialog.current?.showModal();
    else dialog.current?.close();
  }, [image]);
  return (
    <dialog
      ref={dialog}
      aria-label={image?.alt || "Image"}
      className="lightbox"
      onClose={onClose}
      onClick={(event) => {
        if (!(event.target instanceof HTMLImageElement)) event.currentTarget.close();
      }}
    >
      {image && (
        <div className="flex min-h-full flex-col gap-3 p-3">
          <Button className="self-end" onClick={() => dialog.current?.close()}>
            Close
          </Button>
          <img className="lightbox-image" src={image.src} alt={image.alt} />
        </div>
      )}
    </dialog>
  );
}
