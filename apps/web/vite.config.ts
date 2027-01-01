import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [tailwindcss(), react()],
  server: {
    proxy: {
      '/api': 'http://localhost:3180',
      '/download': 'http://localhost:3180',
      '/icons': 'http://localhost:3180',
      '/source.json': 'http://localhost:3180',
      '/sources': 'http://localhost:3180',
      '/distly.json': 'http://localhost:3180',
    },
  },
});
