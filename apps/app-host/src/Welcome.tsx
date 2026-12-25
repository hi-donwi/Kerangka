/**
 * The page `/app` opens on when the model gives it no home of its own: a plain "Hello, World"
 * with the way into the app, the API and the docs, as the first page of a new project.
 *
 * A model replaces it by declaring a view named `home` (the page's route `/`) or `navigation`
 * (which gives each role a landing page); `showsWelcome` in `routes.ts` decides.
 */

import type { ReactNode } from "react";
import type { ScreenView } from "@kerangka/uidl";
import mark from "../../studio/src/mark.svg";
import { listedScreens, screenLabel } from "./routes";

const DOCS_URL = "https://github.com/hi-donwi/Kerangka#readme";

export function Welcome({ screens, root = "" }: { screens: ScreenView[]; root?: string }) {
  const listed = listedScreens(screens);
  return (
    <section className="welcome" aria-labelledby="welcome-title">
      <img className="welcome-mark" src={mark} alt="" width="56" height="56" />
      <h1 id="welcome-title">Hello, World</h1>
      <p className="welcome-lead">
        Your app is running. Kerangka built it from your model, so every entity already has a list, a form and a
        REST endpoint.
      </p>

      <h2 className="welcome-label">Your data</h2>
      {listed.length > 0 ? (
        <ul className="welcome-data">
          {listed.map((screen) => (
            <li key={screen.id}>
              <a href={`#/${encodeURIComponent(screen.id)}`}>
                {screenLabel(screen)}
                <Icon size={16}>
                  <path d="M5 12h14" />
                  <path d="m12 5 7 7-7 7" />
                </Icon>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="welcome-empty">This model has no screens yet. Add an entity to it and they appear here.</p>
      )}

      <h2 className="welcome-label">Explore</h2>
      <div className="welcome-cards">
        <Card href={`${root}/`} title="Developer index" text="Try every endpoint in the playground.">
          <rect width="7" height="7" x="3" y="3" rx="1" />
          <rect width="7" height="7" x="14" y="3" rx="1" />
          <rect width="7" height="7" x="14" y="14" rx="1" />
          <rect width="7" height="7" x="3" y="14" rx="1" />
        </Card>
        <Card href={`${root}/openapi.json`} title="API reference" text="The OpenAPI 3.1 description of this app.">
          <path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" />
          <path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />
        </Card>
        <Card href={DOCS_URL} external title="Documentation" text="Guides and the model reference, on GitHub.">
          <path d="M12 7v14" />
          <path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />
        </Card>
      </div>

      <p className="welcome-note">
        This page shows until your model has a home of its own. Add a view named <code>home</code> to replace it.
      </p>
    </section>
  );
}

function Card(props: { href: string; title: string; text: string; external?: boolean; children: ReactNode }) {
  return (
    <a
      className="welcome-card"
      href={props.href}
      {...(props.external ? { target: "_blank", rel: "noreferrer noopener" } : {})}
    >
      <span className="welcome-card-title">
        <Icon size={18}>{props.children}</Icon>
        {props.title}
        {props.external ? <span className="visually-hidden"> (opens in a new tab)</span> : null}
      </span>
      <span className="welcome-card-text">{props.text}</span>
    </a>
  );
}

function Icon({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg
      className="welcome-icon"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}
