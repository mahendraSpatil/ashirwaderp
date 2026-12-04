import mongoose from 'mongoose';
import dotenv from 'dotenv';

dotenv.config();

const { createApp } = await import('./app.js');

const PORT = process.env.PORT || 5000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/medichain';

const app = createApp();

// Try to connect to MongoDB; if it fails, start the server in 'offline' mode
mongoose
  .connect(MONGODB_URI)
  .then(async () => {
    console.log('Connected to MongoDB');
    // Move any scan files still embedded in patient records into their own collection
    // (one-off; does nothing once done). Runs in the background so startup isn't delayed.
    const { migrateEmbeddedDocuments } = await import('./services/documents.js');
    migrateEmbeddedDocuments().catch((err) => console.error('[documents] migration failed:', err.message));
  })
  .catch((err) => {
    console.warn('MongoDB connection error:', err.message);
    console.warn('Starting server without database (demo/offline mode)');
  })
  .finally(() => {
    app.listen(PORT, () => {
      console.log(`Ashirwad Nursing Home ERP server running on port ${PORT}`);
    });
  });
