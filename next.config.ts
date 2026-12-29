import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Allow the dev server to be opened from a phone on the same LAN.
  allowedDevOrigins: ["192.168.31.28"],
  reactStrictMode: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "res.cloudinary.com" },
      { protocol: "https", hostname: "images.unsplash.com" },
      { protocol: "https", hostname: "bazar-dukan-backend.onrender.com" },
    ],
  },
};

export default nextConfig;
