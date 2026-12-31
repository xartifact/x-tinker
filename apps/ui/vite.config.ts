import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: `http://localhost:${process.env.PORT ?? 3200}`,
        changeOrigin: true,
      },
      "/trpc": {
        target: `http://localhost:${process.env.PORT ?? 3200}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
