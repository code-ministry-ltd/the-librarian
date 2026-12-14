import "@fontsource/fraunces/400.css";
import "@fontsource/fraunces/500.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/newsreader/400.css";
import "@fontsource/newsreader/500.css";
import "./styles/reading-room.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { LibrarianApp } from "./LibrarianApp.js";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <LibrarianApp />
    </StrictMode>,
  );
}
