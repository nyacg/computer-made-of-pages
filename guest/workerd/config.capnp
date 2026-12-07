# A Durable Object, served by workerd, inside a Linux machine that is itself a Durable Object.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .counter),
    (name = "do-disk", disk = (path = "/root/do/data", writable = true)),
  ],
  sockets = [ (name = "http", address = "0.0.0.0:8080", http = (), service = "main") ],
);

const counter :Workerd.Worker = (
  compatibilityDate = "2026-11-01",
  modules = [ (name = "worker", esModule = embed "counter.js") ],
  durableObjectNamespaces = [ (className = "Counter", uniqueKey = "counter-in-a-computer", enableSql = true) ],
  durableObjectStorage = (localDisk = "do-disk"),
  bindings = [ (name = "COUNTER", durableObjectNamespace = "Counter") ],
);
