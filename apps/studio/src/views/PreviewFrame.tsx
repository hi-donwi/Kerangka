import { useEffect, useMemo, useRef, useState } from "react";
import type { ScreenInfo } from "../../../../packages/studio-server/src/contracts.js";
import { previewPayload } from "../preview-policy";
import { previewHighlightMessage, readPreviewSelection } from "../preview-selection";
import { studioBase } from "../studio-api";

type Synthetic = Record<string, Array<Record<string, unknown>>>;

/**
 * One screen in the isolated preview frame (`preview.html`): a sandboxed document with an
 * opaque origin and no network, sent a policy-checked copy of the screen over its own channel.
 * The frame shows one document, so mount this with a key per screen, viewer, and revision.
 */
interface PreviewFrameProps {
  screen: ScreenInfo;
  revision: string;
  synthetic: Synthetic;
  /** The node selected in the preview or beside it. The frame marks it so the author sees it. */
  selected: string | null;
  onSelect: (node: string | null) => void;
}

export function PreviewFrame({ screen, revision, synthetic, selected, onSelect }: PreviewFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [channel] = useState(() => crypto.randomUUID());
  const [height, setHeight] = useState(480);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const admission = useMemo<{ payload?: ReturnType<typeof previewPayload>; refusal?: string }>(() => {
    try {
      return { payload: previewPayload(screen, revision, synthetic, channel) };
    } catch (reason) {
      return { refusal: reason instanceof Error ? reason.message : "Preview admission failed." };
    }
  }, [screen, revision, synthetic, channel]);
  const payload = admission.payload ?? null;
  const mark = () => frame.current?.contentWindow?.postMessage(previewHighlightMessage(channel, revision, selected), "*");
  const send = () => {
    if (!payload) return;
    frame.current?.contentWindow?.postMessage(payload, "*");
    mark();
  };

  useEffect(() => {
    const receive = (event: MessageEvent<unknown>) => {
      // Only this frame, at its opaque origin, on this channel may talk to the console.
      if (event.source !== frame.current?.contentWindow || event.origin !== "null") return;
      if (typeof event.data !== "object" || event.data === null) return;
      const data = event.data as Record<string, unknown>;
      if (data.channel !== channel) return;
      if (data.type === "studio.preview.ready") send();
      else if (data.type === "studio.preview.select") {
        const nodeId = readPreviewSelection(data, channel, revision);
        if (nodeId) onSelect(nodeId);
      } else if (
        data.type === "studio.preview.height" &&
        typeof data.height === "number" &&
        Number.isInteger(data.height) &&
        data.height >= 100 &&
        data.height <= 10000
      )
        setHeight(data.height);
      else if (data.type === "studio.preview.error") setFailed(true);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
    // `send` reads the payload, which changes only with the screen, and the selected node.
  }, [channel, revision, payload, selected, onSelect]);

  useEffect(mark, [channel, revision, selected]);

  if (!payload)
    return (
      <div className="preview-refused" role="alert">
        <p className="empty-title">Preview is source-only.</p>
        <p>{admission.refusal}</p>
        <p className="muted">The source is unchanged. Read it on the Map or in the model file instead.</p>
      </div>
    );
  return (
    <div className="preview-pane">
      <div className="preview-bar">
        <p data-testid="preview-selection" className="muted">
          {selected ? `Selected node: ${selected}` : "Select a node in the preview to inspect it."}
        </p>
        <button
          type="button"
          className="button"
          onClick={() => {
            setFailed(false);
            onSelect(null);
            setReload((value) => value + 1);
          }}
        >
          Reload preview
        </button>
      </div>
      {failed ? (
        <p className="callout-error" role="alert">
          The isolated renderer could not draw this screen.
        </p>
      ) : null}
      <div className="preview-scroll" role="region" aria-label="Preview scroll area" tabIndex={0}>
        <iframe
          ref={frame}
          key={reload}
          title="Synthetic UIDL preview"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          tabIndex={-1}
          height={height}
          src={`${studioBase()}preview.html#channel=${channel}`}
          onLoad={send}
        />
      </div>
    </div>
  );
}
