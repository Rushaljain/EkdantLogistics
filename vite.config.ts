import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiKey = 
    env.VITE_GEMINI_API_KEY || 
    env.PDF_Parser || 
    env.PDF_PARSER || 
    env.VITE_PDF_PARSER || 
    process.env.VITE_GEMINI_API_KEY || 
    process.env.PDF_Parser || 
    process.env.PDF_PARSER || 
    '';

  return {
    plugins: [react()],
    server: {
      host: true,
      port: 5173,
    },
    define: {
      'import.meta.env.PDF_Parser': JSON.stringify(apiKey),
      'import.meta.env.VITE_GEMINI_API_KEY': JSON.stringify(apiKey),
      'process.env.PDF_Parser': JSON.stringify(apiKey),
    },
    build: {
      chunkSizeWarningLimit: 1000,
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
              { name: 'vendor-exceljs', test: /node_modules[\\/]exceljs[\\/]/, priority: 25 },
              { name: 'vendor-xlsx', test: /node_modules[\\/]xlsx[\\/]/, priority: 25 },
              { name: 'vendor-docx', test: /node_modules[\\/](docx-preview|docxtemplater|pizzip|jszip)[\\/]/, priority: 20 },
              { name: 'vendor-supabase', test: /node_modules[\\/]@supabase[\\/]/, priority: 20 },
              { name: 'vendor-ui', test: /node_modules[\\/](lucide-react|@tanstack)[\\/]/, priority: 15 },
            ],
          },
        },
      },
    },
  };
});
