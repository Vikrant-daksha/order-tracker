import { httpServerHandler } from "cloudflare:node";
import app from "./app";

// Port number acts as an internal routing key for Cloudflare's httpServerHandler
app.listen(8080);

export default httpServerHandler({ port: 8080 });

