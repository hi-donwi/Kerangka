import type { ReactNode } from "react";
import { lazyPart, type LazyPart } from "../lazy-part";
import type { Canvas, Workspace } from "./workspace";

/** What a link from another canvas asked this one to open on. */
export type CanvasFocus = Parameters<Workspace["open"]>[1];

type CanvasView = (props: { workspace: Workspace; focus: CanvasFocus }) => ReactNode;

/** Each canvas is its own file, fetched when its tab is first opened. */
export const canvases: Record<Canvas, LazyPart<CanvasView>> = {
  map: lazyPart(async () => {
    const { MapView } = await import("./MapView");
    return ({ workspace }) => <MapView workspace={workspace} />;
  }),
  data: lazyPart(async () => {
    const { DataView } = await import("./DataView");
    return ({ workspace, focus }) => <DataView workspace={workspace} focus={focus.entity} />;
  }),
  api: lazyPart(async () => {
    const { ApiView } = await import("./ApiView");
    return ({ workspace, focus }) => <ApiView workspace={workspace} focusEntity={focus.entity} focusEndpoint={focus.endpoint} />;
  }),
  frontend: lazyPart(async () => {
    const { FrontendView } = await import("./FrontendView");
    return ({ workspace, focus }) => <FrontendView workspace={workspace} focusScreen={focus.screen} />;
  }),
  automations: lazyPart(async () => {
    const { AutomationsView } = await import("./AutomationsView");
    return ({ workspace }) => <AutomationsView workspace={workspace} />;
  }),
  access: lazyPart(async () => {
    const { AccessView } = await import("./AccessView");
    return ({ workspace }) => <AccessView workspace={workspace} />;
  }),
};

/** The canvas a project opens on. */
export const FIRST_CANVAS: Canvas = "map";
