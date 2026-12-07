import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    port: 5180,
    strictPort: true,
    proxy: { "/graphql": `http://localhost:${process.env.API_PORT ?? 4100}` },
  },
});
