// SQLite write locks and WAL checkpoints must not stall HTTP, WebSocket or session control.
import { parentPort, workerData } from "node:worker_threads";
import { ServiceEventLog, type ServiceLogMessage } from "./service-event-log.ts";

const { path, profile, version } = workerData;
const log = new ServiceEventLog(path, profile, version);
parentPort!.on("message", (message: ServiceLogMessage) => {
	for (const event of message.events) log.record(event);
	if (message.kind === "close") {
		log.close();
		parentPort!.close();
		return;
	}
	log.flush();
	parentPort!.postMessage(log.health());
});
