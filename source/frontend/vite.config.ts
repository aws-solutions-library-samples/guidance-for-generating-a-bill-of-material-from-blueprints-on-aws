// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],

  resolve: {
    alias: {
      "@": new URL("./src", import.meta.url).pathname,
    },
  },

  build: {
    outDir: "build",
    sourcemap: true,
    rollupOptions: {
      output: {
        // Vite 8 / rolldown replaced the object form of `manualChunks`
        // with ordered `codeSplitting.groups` matched against module ids.
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              test: /[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom)[\\/]/,
            },
            {
              name: "ui-vendor",
              test: /[\\/]node_modules[\\/]@radix-ui[\\/]/,
            },
            {
              name: "auth-vendor",
              test: /[\\/]node_modules[\\/](react-oidc-context|aws-amplify|@aws-amplify)[\\/]/,
            },
          ],
        },
      },
    },
  },

  server: {
    port: 3000,
    open: true,
  },
})
