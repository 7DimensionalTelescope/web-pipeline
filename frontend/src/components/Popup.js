import React, { useEffect, useMemo, useRef } from "react";
import { baseurl } from "../config";

/**
 * Shared modal used by PipelineTable, Queue and QA.
 *
 * The markup (.popup-overlay / .popup / .popup-header / .popup-content) and
 * every class name below are the ones the existing stylesheets already target;
 * the popup rules live in styles/PipelineTable.css, which all three call sites
 * import, so this component needs no stylesheet of its own.
 *
 * Props:
 *   content      typed payload to render (see renderPayload below):
 *                  - a string             -> log/text view with [ERROR]/[WARNING] highlighting
 *                  - { type: 'images', content: [...], names: [...] } -> image gallery;
 *                    with no image: reason, status, waitsFor, figureDir
 *                  - { type: 'error', content: '...' }                -> error text
 *                  - anything else                                    -> rendered verbatim in <pre>
 *   open         optional explicit open flag; defaults to Boolean(content)
 *   onClose      called on ✕, click-outside and Escape. Pass a stable
 *                (useCallback) function so the listeners are not re-bound on
 *                every render.
 *   title        heading shown above the image gallery (default "Images")
 *   onImageClick called with the image filename when a gallery thumbnail is
 *                clicked; each call site opens images its own way.
 *   children     when given, replaces the payload rendering entirely - used for
 *                call-site-specific bodies such as PipelineTable's comments UI.
 */

/**
 * Render log text line by line, colouring [ERROR] / [WARNING] lines.
 *
 * The text is split once (not once per line), and runs of ordinary lines are
 * emitted as a single string child instead of one <span> per line. A pipeline
 * log is thousands of lines of which a handful are tagged, so this is the
 * difference between thousands of DOM nodes and a few dozen. The rendered
 * characters are byte-for-byte the same - the plain runs keep their newlines -
 * and every [ERROR]/[WARNING] line still gets its own span with the
 * error-line / warning-line class the stylesheet targets.
 */
export function renderLogLines(text) {
  const lines = String(text).split("\n");
  const out = [];
  let plainRun = null; // buffered consecutive untagged lines

  const flushPlain = () => {
    if (plainRun !== null) {
      out.push(plainRun);
      plainRun = null;
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const suffix = index < lines.length - 1 ? "\n" : "";
    let className;
    if (line.includes("[ERROR]")) {
      className = "error-line";
    } else if (line.includes("[WARNING]")) {
      className = "warning-line";
    }

    if (className === undefined) {
      plainRun = plainRun === null ? line + suffix : plainRun + line + suffix;
      continue;
    }

    flushPlain();
    out.push(
      <span key={index} className={className}>
        {line}
        {suffix}
      </span>
    );
  }
  flushPlain();

  return out;
}

/** Popup payload for an /api/images answer (or its error body) on a row; a Queue row carries waits_for. */
export function imagesPayload(row, data) {
  return {
    type: "images",
    rowData: row,
    content: data?.images || [],
    names: data?.names,
    reason: data?.reason || data?.error,
    figureDir: data?.figure_dir,
    status: row.status,
    waitsFor: row.waits_for,
  };
}

const Popup = ({ content, open, onClose, title = "Images", onImageClick, children }) => {
  const popupRef = useRef(null);
  const isOpen = open === undefined ? Boolean(content) : open;

  // Click outside the popup body closes it.
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleClickOutside = (event) => {
      if (popupRef.current && !popupRef.current.contains(event.target)) {
        onClose();
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen, onClose]);

  // Escape closes it.
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleEscKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleEscKey);
    return () => document.removeEventListener("keydown", handleEscKey);
  }, [isOpen, onClose]);

  // Built once per payload instead of on every render of the call site.
  // Queue re-renders every poll (20 s) while a popup is open, and rebuilding a
  // multi-thousand-line log body each time is pure waste: `content` lives in
  // the parent's state, so its identity only changes when the payload does.
  const payload = useMemo(() => {
    if (!isOpen || children) return null;

    if (content && content.type === "images") {
      const images = Array.isArray(content.content) ? content.content : [];
      const names = content.names || [];
      return (
        <div>
          <h3>{title}</h3>
          {images.length > 0 ? (
            <div className="image-gallery">
              {images.map((imageName, index) => {
                const label = names[index] || imageName;
                return (
                  <div key={index} className="image-item">
                    <h4>{label}</h4>
                    <img
                      src={`${baseurl}/image?filename=${encodeURIComponent(imageName)}`}
                      alt={label}
                      width="200"
                      height="200"
                      onClick={onImageClick ? () => onImageClick(imageName) : undefined}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="no-images">
              <p>No images: {content.reason || "none found"}</p>
              {content.status && <p>Status: {content.status}</p>}
              {content.waitsFor?.length > 0 && (
                <p>
                  Waits for:{" "}
                  {content.waitsFor.map((w) => `${w.name} (${w.status})`).join(", ")}
                </p>
              )}
              {content.figureDir && <p>Figure directory: {content.figureDir}</p>}
            </div>
          )}
        </div>
      );
    }

    if (typeof content === "string") {
      return <pre className="log-content">{renderLogLines(content)}</pre>;
    }

    if (content && content.type === "error") {
      return <pre className="log-content">{content.content || "Error loading content"}</pre>;
    }

    return <pre className="log-content">{content}</pre>;
  }, [isOpen, children, content, title, onImageClick]);

  if (!isOpen) return null;

  return (
    <div className="popup-overlay">
      <div className="popup" ref={popupRef}>
        <div className="popup-header">
          <button className="close-popup" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="popup-content">{children || payload}</div>
      </div>
    </div>
  );
};

/**
 * Memoised: the tables that host this popup re-render on every poll, and the
 * popup's own props (content from state, useCallback'd handlers, and a `null`
 * children when the call site is not rendering its own body) are stable across
 * those renders, so the whole modal - including a long log - can be skipped.
 */
export default React.memo(Popup);
