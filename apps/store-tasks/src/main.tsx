import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, takeSignIn, takeTarget } from "./App";
import { GoalsPage } from "./Goals";
import { PullToRefresh } from "./PullToRefresh";
import { ProjectScreen } from "./Tracker";
import "./index.css";
import { recordErrors } from "./steps";

recordErrors();

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register("/sw.js");
}

// Read before routing: coming back from Google sign-in may move a project member to their project's page.
const signInError = takeSignIn();
const target = takeTarget();
const project = /^\/p\/([\w-]+)\/?$/.exec(location.pathname)?.[1];
const goals = /^\/goals\/?$/.test(location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {goals ? <GoalsPage signInError={signInError} /> : project ? <ProjectScreen id={project} signInError={signInError} /> : <App signInError={signInError} link={target} />}
    <PullToRefresh />
  </StrictMode>,
);
