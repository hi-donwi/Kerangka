import { createRoot } from "react-dom/client";
import { App } from "./App";
import "uidl-runtime/style.css";
import "./app.css";
import "./rows.css";

createRoot(document.getElementById("root")!).render(<App />);
