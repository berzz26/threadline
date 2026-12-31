import { render } from "preact";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import { App } from "./app";
import "./styles.css";

render(<App />, document.getElementById("app")!);
