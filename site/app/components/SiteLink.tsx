import NextLink from "next/link";
import type { ComponentProps } from "react";

/**
 * next/link without viewport prefetch; use this instead of importing next/link.
 * A prefetch is an RSC request, which the edge cache and the prerendered documents both
 * skip, so every visible link cost one uncached server render per page view (8-50 ms CPU;
 * Workers Free allows 10 ms). The footer alone links five pages. Clicking still navigates
 * client-side.
 */
export default function Link(props: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={false} {...props} />;
}
