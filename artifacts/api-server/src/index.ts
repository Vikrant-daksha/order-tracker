// env MUST be the very first import — it loads dotenv and validates all vars.
// If anything is missing the process exits with a clear error before any
// other module has a chance to silently read undefined from process.env.
import { env } from "./lib/env";
import app from "./app";

const port = env.PORT;

app.listen(port, () => {
  console.log(`[server] listening on http://localhost:${port}`);
});
