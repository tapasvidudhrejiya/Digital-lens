// Deployment settings for the hosted Digital Lens™ version.
// After you deploy the Cloudflare Worker (see DEPLOY.md), paste its URL here and commit.
// Every visitor will then use it automatically. Users can still override it in Settings.
window.TSD_CONFIG = {
  proxyUrl: 'https://digital-lens-proxy.tapasvi-dudhrejiya.workers.dev',
  // Google OAuth Client ID for "Export to Google Sheets" (Ecommerce Audit). See DEPLOY.md.
  googleClientId: '',
};
