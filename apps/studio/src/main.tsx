import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import { App } from "./App";
import "./style.css";
import "./styles/responsive.css";

createRoot(document.getElementById("root")!).render(<App />);
