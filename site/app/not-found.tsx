import type { Metadata } from "next";
import NotFoundView from "./components/NotFoundView";

export const metadata: Metadata = {
  title: "Page not found",
  robots: { index: false, follow: false },
};

// Keep the markup in the client component: see NotFoundView.
export default function NotFound() {
  return <NotFoundView />;
}
