import type { JSX } from "react";
import { Link } from "react-router-dom";
import { useMediaState, usePlayAction, useStepScene, useWingScenes, type WingPlayAction } from "../api/queries.js";
import { ApiError } from "../api/api-error.js";
import { useConfirmSceneRecall } from "./ConfirmDialog.js";

/** What a card says while the console does not answer: its last state is not known, not "none". */
export const CONSOLE_UNKNOWN = "Unknown (console not answering)";

/**
 * Why a card's state is unknown, from the error its read failed with. Only the server saying the
 * console did not answer (502, 504) blames the console; a sign-in refused, a server failure or the
 * server itself out of reach each say what they are.
 */
export function unknownText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 502 || err.status === 504) return CONSOLE_UNKNOWN;
    if (err.status === 401) return "Unknown (sign in again)";
    if (err.status === 403) return "Unknown (not allowed for this sign-in)";
    if (err.status === 503) return "Unknown (the server is restarting)";
    return "Unknown (server error)";
  }
  return "Unknown (server not reachable)";
}

/**
 * What matters during a service, at a glance: the active scene, the USB player and the recorder,
 * each with the one or two actions you'd reach for, and a link to its full tab.
 */
export function ConsoleSummary(): JSX.Element {
  const scenes = useWingScenes();
  const media = useMediaState();
  const stepScene = useStepScene();
  const playAction = usePlayAction();
  const confirmRecall = useConfirmSceneRecall();

  const current = scenes.data?.current as { index?: number | null; name?: string; show?: string } | undefined;

  async function step(direction: "prev" | "next") {
    const list = scenes.data?.scenes ?? [];
    const at = list.findIndex((scene) => scene.index === current?.index);
    const neighbour = at < 0 ? undefined : list[direction === "prev" ? at - 1 : at + 1];
    const label = neighbour ? `scene ${neighbour.index} “${neighbour.name}”` : direction === "prev" ? "the previous scene" : "the next scene";
    if (await confirmRecall(label)) stepScene.mutate(direction);
  }
  // A query in error (the console not answering, or another failure, said as such): what was read before may be stale, so nothing of it
  // is shown as the console's state. "No show loaded" or "Not recording" there would be a guess.
  const scenesUnknown = scenes.isError;
  const mediaUnknown = media.isError;
  const scenesUnknownText = unknownText(scenes.error);
  const mediaUnknownText = unknownText(media.error);
  const play = mediaUnknown ? undefined : media.data?.play;
  const rec = mediaUnknown ? undefined : media.data?.rec;
  const playing = play?.state === "PLAY";
  const recording = rec?.state === "REC";

  return (
    <div className="stat-grid console-summary">
      <div className="stat">
        <span className="stat__label">Scene</span>
        <span className="stat__value">{scenesUnknown ? "—" : current?.name || (scenes.isLoading ? "…" : "—")}</span>
        <span className="stat__hint">
          {scenesUnknown ? scenesUnknownText : scenes.isLoading ? "…" : current?.show ? `Show: ${current.show}` : "No show loaded"}
        </span>
        <div className="stat__actions">
          <button type="button" disabled={stepScene.isPending || !scenes.data || scenesUnknown} onClick={() => void step("prev")}>
            ← Prev
          </button>
          <button type="button" disabled={stepScene.isPending || !scenes.data || scenesUnknown} onClick={() => void step("next")}>
            Next →
          </button>
          <Link to="/wing?tab=scenes" className="stat__link">
            All scenes
          </Link>
        </div>
      </div>

      <div className="stat">
        <span className="stat__label">USB player</span>
        <span className="stat__value">
          {play ? (
            <span className={"state-chip" + (playing ? " state-chip--on" : "")}>{play.state || "—"}</span>
          ) : media.isLoading ? (
            "…"
          ) : (
            "—"
          )}
        </span>
        <span className="stat__hint" title={play?.file}>
          {mediaUnknown ? mediaUnknownText : media.isLoading ? "…" : play?.song || play?.file || "No track"}
        </span>
        <div className="stat__actions">
          <button
            type="button"
            disabled={!play || playAction.isPending}
            onClick={() => playAction.mutate({ action: (playing ? "PAUSE" : "PLAY") as WingPlayAction })}
          >
            {playing ? "Pause" : "Play"}
          </button>
          <button type="button" disabled={!play || playAction.isPending} onClick={() => playAction.mutate({ action: "STOP" as WingPlayAction })}>
            Stop
          </button>
          <Link to="/wing?tab=media" className="stat__link">
            Media
          </Link>
        </div>
      </div>

      <div className="stat">
        <span className="stat__label">Recorder</span>
        <span className="stat__value">
          {rec ? <span className={"state-chip" + (recording ? " state-chip--rec" : "")}>{rec.state || "—"}</span> : media.isLoading ? "…" : "—"}
        </span>
        <span className="stat__hint">
          {mediaUnknown
            ? mediaUnknownText
            : media.isLoading
              ? "…"
              : recording
                ? `${rec?.file || "Recording"} · ${rec?.time.display ?? ""}`
                : rec?.file || "Not recording"}
        </span>
        <div className="stat__actions">
          <Link to="/wing?tab=media" className="stat__link">
            Recorder controls
          </Link>
        </div>
      </div>
    </div>
  );
}
