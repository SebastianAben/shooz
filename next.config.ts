import type { NextConfig } from "next";

/** Only for players: in development a changed drawing must show at once. */
const artRule = {
  // Drawings have no version in their name, so they are kept for an hour only. Without this the
  // browser asks again for each of the 60 files at every visit.
  source: "/art/:path*",
  headers: [{ key: "Cache-Control", value: "public, max-age=3600, stale-while-revalidate=86400" }],
};

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  reactStrictMode: true,
  headers: () => [
    {
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        // No other site may show the game in a frame and lead a click to it.
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ],
    },
    ...(process.env.NODE_ENV === "production" ? [artRule] : []),
  ],
  allowedDevOrigins: [
    "100.71.106.126",
    "sebastians-macbook-air",
    "*.ts.net",
    "**.ts.net",
    "192.168.0.101",
    "*.local",
  ],
};

export default nextConfig;
