import { createApp } from './app.js';
import { activeProvider } from './providers/index.js';

// Refuse to start with an unsafe payment setup (for example the fake sandbox provider in production).
activeProvider();

const port = Number(process.env.PORT ?? 3000);
createApp().listen(port, () => console.log(`iTicket API listening on ${port}`));
