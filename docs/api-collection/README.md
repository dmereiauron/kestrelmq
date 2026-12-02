# KestrelMQ API Collection

A ready-to-import [Postman Collection v2.1](https://schema.getpostman.com/json/collection/v2.1.0/collection.json) covering the REST API (`/v1`) and the MCP endpoint (`/mcp`). [Bruno](https://www.usebruno.com/) imports the same file.

| File | Contents |
| :--- | :--- |
| `KestrelMQ.postman_collection.json` | 51 requests in 11 folders: Health, Auth, Workspaces, Endpoints (Integrations), Templates, Routing Rules, Event Schemas, Events, Deliveries, Inbound Sources, MCP |
| `KestrelMQ.local.postman_environment.json` | `baseUrl` = `http://localhost:3000` |

## Import

**Postman:** *Import* → select both JSON files → pick the **KestrelMQ Local** environment.

**Bruno:** *Import Collection* → *Postman Collection* → select `KestrelMQ.postman_collection.json` → choose a folder to save it in. Set `baseUrl` in the collection variables if your API is not on `localhost:3000`.

## Walkthrough

Requests chain through collection variables that post-response scripts fill in:

1. **Auth / Register** (or **Login**) stores `accessToken` and `refreshToken`.
2. **Workspaces / Create workspace** stores `workspaceId`.
3. **Workspaces / Create API key** stores `apiKey` (`kmq_live_...`, shown only once).
4. **Endpoints / Create webhook endpoint** stores `integrationId`. Point `credentials.url` at a receiver you control, such as a local tunnel or a request inspector.
5. **Templates / Create template** and **Routing Rules / Create rule** wire `order.*` events to the endpoint.
6. **Events / Send event** stores `eventId` and the first `deliveryId`.
7. **Deliveries** and **MCP** requests then work against that workspace.

Authentication by folder:

| Folders | Auth |
| :--- | :--- |
| Auth (register, login, refresh), Health, inbound gateway | none |
| Workspaces, Endpoints, Templates, Routing Rules, Event Schemas, Inbound Sources | `Bearer {{accessToken}}` + `X-Workspace-Id: {{workspaceId}}` |
| Events, Deliveries, MCP | `Bearer {{apiKey}}` |

The full, always-current reference is the Swagger UI at `{{baseUrl}}/docs`. If a request here disagrees with it, Swagger wins; please open an issue.

## Security

The collection holds no credentials. Tokens and API keys are captured into collection variables at run time. Before you export or share a collection, clear `accessToken`, `refreshToken` and `apiKey`.
