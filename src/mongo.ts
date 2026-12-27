import { type Db, MongoClient } from "mongodb";
import { config } from "./config";

let client: MongoClient | null = null;
let dbInstance: Db | null = null;
let connectPromise: Promise<Db> | null = null;

export async function connectMongo(
	uri = config.mongo.uri,
	dbName = config.mongo.dbName,
): Promise<Db> {
	if (dbInstance) return dbInstance;
	if (connectPromise) return connectPromise;

	connectPromise = (async () => {
		const nextClient = new MongoClient(uri);
		await nextClient.connect();
		client = nextClient;
		dbInstance = nextClient.db(dbName);
		return dbInstance;
	})();

	try {
		return await connectPromise;
	} finally {
		connectPromise = null;
	}
}

export async function getMongoDb(): Promise<Db> {
	return dbInstance ?? connectMongo();
}

export async function closeMongo(): Promise<void> {
	if (client) {
		await client.close();
		client = null;
		dbInstance = null;
	}
}
