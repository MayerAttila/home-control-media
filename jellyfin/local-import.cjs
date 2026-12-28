const { parentPort, workerData } = require("node:worker_threads");
const batch = require("./batch.cjs"),
  files = require("./importer.cjs");
async function run({ action, root, paths, directory, rows, selection, plans }) {
  switch (action) {
    case "storage":
      return files.storage(await files.libraries(root));
    case "collect":
      return batch.collect(paths, directory);
    case "prepare":
      return batch.prepare(rows, selection, await files.libraries(root));
    case "execute":
      return batch.execute(plans, (n, total) =>
        parentPort.postMessage({ n, total }),
      );
    default:
      throw Error("Unknown import operation");
  }
}
run(workerData).then((result) => parentPort.postMessage({ result }));
