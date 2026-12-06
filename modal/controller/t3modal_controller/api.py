"""The controller's HTTPS API (implementation.md §6.3, §6.7).

The laptop sends the admin token. A daemon signs each request with its machine secret, and may use
only the routes in MACHINE_ROUTES, and only for its own machine. Every other route refuses it.
"""

import hmac
import json
from collections.abc import Callable, MutableMapping
from dataclasses import dataclass
from typing import Any

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel

from .controller import Cloud, ConnectFailed, Controller, InvalidBudget, InvalidCredential, InvalidName, InvalidT3Version, UnknownCredentialKind, credential_keys
from .machines import BudgetExceeded, Busy, NotRunning, StaleSandbox, rollover_at
from .lease import StateLocked
from .signing import Nonces, Refused, check
from .sizes import UnknownSize
from .store import StateStore

LAST_UNIX_TIME_S = 253_402_300_799  # 9999-12-31T23:59:59Z, the last time a UTC day key can hold

# (method, route path) pairs a machine secret may call. A route added later stays closed to machines
# until it is listed here.
MACHINE_ROUTES = {
    ("POST", "/machines/{machine_id}/heartbeat"),
    ("POST", "/machines/{machine_id}/sleep"),
    ("GET", "/ops/{op_id}"),
}


class Unauthorized(Exception):
    def __init__(self, reason: str | None = None):
        self.reason = reason


class Forbidden(Exception):
    pass


@dataclass(frozen=True)
class Caller:
    machine_id: str | None  # None for the admin


class Heartbeat(BaseModel):
    sandboxId: str
    nextDueAt: int | None
    keepAwakeUntil: int


class Sleep(BaseModel):
    sandboxId: str
    mode: str
    sequence: Any = None
    acked: bool = False
    wakeAfter: bool = False


class CreateMachine(BaseModel):
    name: str
    size: str
    t3Version: str
    force: bool = False  # boots over the budget (§6.5). Only the admin token reaches this route


class WakeMachine(BaseModel):
    force: bool = False  # as for a create


class ResizeMachine(BaseModel):
    size: str


def signed_path(scope: dict[str, Any]) -> str:
    """The path and query string as the client sent them, which is what the daemon signs. An ASGI
    server may leave raw_path out or set it to None, so the decoded path is the fallback."""
    path = scope.get("raw_path") or scope["path"].encode()
    query = scope.get("query_string", b"")
    return (path + (b"?" + query if query else b"")).decode("latin-1")


def machine_view(m) -> dict[str, Any]:
    doc = m.to_json()
    keys = ("id", "name", "size", "pendingSize", "power", "sandboxId", "endpoints", "images", "failedImages", "restoredFromPrevious", "stoppedAt", "error", "lastHeartbeatAt", "nextDueAt", "keepAwakeUntil", "memoryFallbacks", "sleepFailures", "lastSleep", "lastSleepOpId", "rerunCommands")
    # The latest time the machine rolls over, even if an agent is working. The laptop warns 20 minutes before (§9.6).
    return {**{k: doc[k] for k in keys}, "rolloverAt": rollover_at(m)}


def create_api(
    *,
    admin_token: str,
    hmac_key: str,
    controller_url: str,
    store: StateStore,
    ops: MutableMapping[str, dict[str, Any]],
    nonces: Nonces,
    cloud: Cloud,
    run_op: Callable[[str], None] | None,
    revision: str,
    modal_version: str,
    clock_ms: Callable[[], int],
) -> FastAPI:
    """run_op starts an operation in the background. None runs it inline before the request returns."""
    if not admin_token:
        raise ValueError("admin_token is empty, which would let any request through")
    if not hmac_key:
        raise ValueError("hmac_key is empty, which would make every machine secret guessable")
    controller = Controller(
        store=store, ops=ops, cloud=cloud, clock_ms=clock_ms, hmac_key=hmac_key, controller_url=controller_url
    )
    def start(op_id: str) -> None:
        if run_op is not None:
            run_op(op_id)
        else:
            controller.perform(op_id, start=start)
    expected = f"Bearer {admin_token}".encode()

    def launch(op_id: str, **answer: str) -> JSONResponse | None:
        """Starts an operation. If it can't start, fails it and returns the 503 to send."""
        try:
            start(op_id)
        except Exception as e:
            error = f"{type(e).__name__}: {e}"
            controller.fail(op_id, error)
            return JSONResponse({"error": "start_failed", "message": error, **answer, "opId": op_id}, status_code=503)
        return None

    async def identify(request: Request) -> Caller:
        if "authorization" in request.headers:
            if not hmac.compare_digest(request.headers["authorization"].encode(), expected):
                raise Unauthorized()
            return Caller(machine_id=None)
        h = request.headers
        names = ("x-t3modal-machine", "x-t3modal-timestamp", "x-t3modal-nonce", "x-t3modal-signature")
        if not all(n in h for n in names):
            raise Unauthorized()
        try:
            # The nonce check writes to Modal's Dict, which blocks, so it runs in a worker thread.
            await run_in_threadpool(
                check,
                hmac_key,
                machine_id=h["x-t3modal-machine"],
                timestamp=h["x-t3modal-timestamp"],
                nonce=h["x-t3modal-nonce"],
                signature=h["x-t3modal-signature"],
                method=request.method,
                path=signed_path(request.scope),
                body=await request.body(),
                now_s=clock_ms() // 1000,
                nonces=nonces,
            )
        except Refused as e:
            raise Unauthorized(e.reason) from None
        return Caller(machine_id=h["x-t3modal-machine"])

    async def authenticate(request: Request) -> None:
        caller = await identify(request)
        if caller.machine_id is not None:
            route = request.scope.get("route")
            if route is None or (request.method, route.path) not in MACHINE_ROUTES:
                raise Forbidden()
        request.state.caller = caller

    api = FastAPI(dependencies=[Depends(authenticate)], docs_url=None, redoc_url=None, openapi_url=None)

    @api.exception_handler(Unauthorized)
    async def unauthorized(_request: Request, exc: Unauthorized):
        body = {"error": "unauthorized"} if exc.reason is None else {"error": "unauthorized", "reason": exc.reason}
        return JSONResponse(body, status_code=401)

    @api.exception_handler(Forbidden)
    async def forbidden(_request: Request, _exc: Forbidden):
        return JSONResponse({"error": "forbidden"}, status_code=403)

    @api.exception_handler(BudgetExceeded)
    async def budget_exceeded(_request: Request, exc: BudgetExceeded):
        # A wake or create that would boot a sandbox once the month's spending reached the budget (§6.5).
        return JSONResponse({"error": "budget_exceeded", "message": str(exc), "spentUsd": exc.spent_usd, "monthlyUsd": exc.monthly_usd}, status_code=402)

    @api.exception_handler(StateLocked)
    async def state_locked(_request: Request, exc: StateLocked):
        # Another container held the machine's lease for 30 s, so the caller tries again (§6.2).
        return JSONResponse({"error": "state_locked", "message": str(exc)}, status_code=503, headers={"Retry-After": "2"})

    @api.get("/version")
    def version():
        return {"revision": revision, "modal": modal_version}

    @api.post("/machines", status_code=202)
    def create_machine(body: CreateMachine):
        try:
            machine_id, op_id = controller.begin_create(name=body.name, size=body.size, t3_version=body.t3Version, force=body.force)
        except InvalidName as e:
            return JSONResponse({"error": "invalid_name", "message": str(e)}, status_code=400)
        except UnknownSize as e:
            return JSONResponse({"error": "unknown_size", "message": str(e)}, status_code=400)
        except InvalidT3Version as e:
            return JSONResponse({"error": "invalid_t3_version", "message": str(e)}, status_code=400)
        if failed := launch(op_id, id=machine_id):
            return failed
        # The only answer that carries the secret. The controller derives it and never stores it.
        return {"id": machine_id, "opId": op_id, "machineSecret": controller.machine_secret(machine_id)}

    @api.get("/machines/{machine_id}")
    def get_machine(machine_id: str):
        m = controller.machine(machine_id)
        if m is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return machine_view(m)

    @api.post("/machines/{machine_id}/heartbeat")
    def heartbeat(machine_id: str, body: Heartbeat, request: Request):
        if request.state.caller.machine_id != machine_id:
            raise Forbidden()
        try:
            found = controller.heartbeat(
                machine_id, sandbox_id=body.sandboxId, next_due_at=body.nextDueAt, keep_awake_until=body.keepAwakeUntil
            )
        except StaleSandbox as e:
            return JSONResponse({"error": "stale_sandbox", "message": str(e)}, status_code=409)
        if not found:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return {}

    @api.post("/machines/{machine_id}/wake", status_code=202)
    def wake(machine_id: str, body: WakeMachine | None = None):
        m = controller.machine(machine_id)
        if m is not None and m.power == "running":
            return JSONResponse(machine_view(m), status_code=200)
        try:
            begun = controller.begin_wake(machine_id, force=body is not None and body.force)
        except Busy as e:
            return JSONResponse({"error": "busy", "message": str(e)}, status_code=409)
        if begun is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        m, new = begun
        if m.power == "running":
            return JSONResponse(machine_view(m), status_code=200)
        return (new and launch(m.start_op_id)) or {"opId": m.start_op_id}

    @api.post("/machines/{machine_id}/endpoints")
    def new_endpoints(machine_id: str):
        try:
            m = controller.new_endpoints(machine_id)
        except (Busy, StaleSandbox) as e:
            # StaleSandbox: the machine moved to another sandbox while the tokens were made.
            return JSONResponse({"error": "busy", "message": str(e)}, status_code=409)
        except NotRunning as e:
            return JSONResponse({"error": "not_running", "message": str(e)}, status_code=409)
        except ConnectFailed as e:
            return JSONResponse({"error": "connect_failed", "message": str(e)}, status_code=502)
        if m is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return machine_view(m)

    @api.post("/machines/{machine_id}/resize")
    def resize(machine_id: str, body: ResizeMachine):
        try:
            m = controller.resize(machine_id, size=body.size)
        except UnknownSize as e:
            return JSONResponse({"error": "unknown_size", "message": str(e)}, status_code=400)
        if m is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return machine_view(m)

    @api.put("/machines/{machine_id}/settings")
    async def put_settings(machine_id: str, request: Request):
        # The body is read here rather than by a model, because FastAPI's 422 answer repeats the input.
        try:
            body = json.loads(await request.body())
        except ValueError:
            return JSONResponse({"error": "invalid_settings", "message": "the body is not JSON"}, status_code=400)
        if not isinstance(body, dict) or set(body) != {"rerunCommands"} or not isinstance(body["rerunCommands"], bool):
            return JSONResponse({"error": "invalid_settings", "message": 'the body must be {"rerunCommands": true or false}'}, status_code=400)
        m = await run_in_threadpool(controller.set_settings, machine_id, rerun_commands=body["rerunCommands"])
        if m is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return machine_view(m)

    @api.post("/machines/{machine_id}/checkpoint", status_code=202)
    def checkpoint(machine_id: str):
        try:
            op_id = controller.begin_checkpoint(machine_id)
        except Busy as e:
            return JSONResponse({"error": "busy", "message": str(e)}, status_code=409)
        except NotRunning as e:
            return JSONResponse({"error": "not_running", "message": str(e)}, status_code=409)
        if op_id is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return launch(op_id) or {"opId": op_id}

    @api.post("/machines/{machine_id}/sleep", status_code=202)
    def sleep(machine_id: str, body: Sleep, request: Request):
        if request.state.caller.machine_id != machine_id:
            raise Forbidden()
        if body.mode not in ("disk", "memory"):
            return JSONResponse({"error": "invalid_mode", "message": 'mode must be "disk" or "memory"'}, status_code=400)
        if body.sequence is not None and (isinstance(body.sequence, bool) or not isinstance(body.sequence, int) or body.sequence <= 0):
            return JSONResponse({"error": "invalid_sequence", "message": "sequence must be a positive integer"}, status_code=400)
        try:
            begun = controller.begin_sleep_op(
                machine_id,
                sandbox_id=body.sandboxId,
                mode=body.mode,
                sequence=body.sequence,
                acked=body.acked,
                wake_after=body.wakeAfter,
            )
        except Busy as e:
            return JSONResponse({"error": "busy", "message": str(e)}, status_code=409)
        except StaleSandbox as e:
            return JSONResponse({"error": "stale_sandbox", "message": str(e)}, status_code=409)
        if begun is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        op_id, new = begun
        return (new and launch(op_id)) or {"opId": op_id}

    @api.post("/machines/{machine_id}/terminate")
    def terminate(machine_id: str):
        try:
            m = controller.terminate(machine_id)
        except Busy as e:
            return JSONResponse({"error": "busy", "message": str(e)}, status_code=409)
        except StateLocked:
            raise
        except Exception as e:
            return JSONResponse({"error": "terminate_failed", "message": f"{type(e).__name__}: {e}"}, status_code=502)
        if m is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return machine_view(m)

    @api.delete("/machines/{machine_id}")
    def delete_machine(machine_id: str):
        try:
            found = controller.delete(machine_id)
        except Busy as e:
            return JSONResponse({"error": "busy", "message": str(e)}, status_code=409)
        except StateLocked:
            raise
        except Exception as e:
            return JSONResponse({"error": "delete_failed", "message": f"{type(e).__name__}: {e}"}, status_code=502)
        if not found:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return {}

    @api.get("/usage")
    def usage(since: int | None = None):
        if since is not None and not 0 <= since <= LAST_UNIX_TIME_S:
            return JSONResponse({"error": "invalid_since", "message": f"since must be a unix time from 0 to {LAST_UNIX_TIME_S}"}, status_code=400)
        return controller.usage(since_ms=None if since is None else since * 1000)

    @api.get("/budget")
    def get_budget():
        return controller.budget()

    @api.put("/budget")
    async def put_budget(request: Request):
        try:
            body = json.loads(await request.body())
        except ValueError:
            return JSONResponse({"error": "invalid_budget", "message": "the body is not JSON"}, status_code=400)
        try:
            if not isinstance(body, dict):
                raise InvalidBudget('the body must be {"monthlyUsd": <dollars>}')
            return await run_in_threadpool(controller.set_budget, body.get("monthlyUsd"))
        except InvalidBudget as e:
            return JSONResponse({"error": "invalid_budget", "message": str(e)}, status_code=400)

    @api.get("/credentials")
    def list_credentials():
        return {"credentials": controller.credentials()}

    @api.put("/credentials/{kind}")
    async def put_credential(kind: str, request: Request):
        # The body is read here rather than by a model, because FastAPI's 422 answer repeats the input.
        try:
            credential_keys(kind)
        except UnknownCredentialKind:
            return JSONResponse({"error": "unknown_credential_kind"}, status_code=404)
        try:
            body = json.loads(await request.body())
        except ValueError:  # JSONDecodeError and UnicodeDecodeError, whose messages quote the body
            return JSONResponse({"error": "invalid_credential", "message": "the body is not JSON"}, status_code=400)
        try:
            if not isinstance(body, dict) or "values" not in body:
                raise InvalidCredential('the body must be {"values": {...}}')
            # Modal's Secret calls block, so they run in a worker thread, as a sync route's would.
            await run_in_threadpool(controller.put_credential, kind, body["values"])
        except InvalidCredential as e:
            return JSONResponse({"error": "invalid_credential", "message": str(e)}, status_code=400)
        return {}

    @api.delete("/credentials/{kind}")
    def delete_credential(kind: str):
        try:
            found = controller.delete_credential(kind)
        except UnknownCredentialKind:
            return JSONResponse({"error": "unknown_credential_kind"}, status_code=404)
        if not found:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return {}

    @api.get("/ops/{op_id}")
    def get_op(op_id: str, request: Request):
        op = controller.op(op_id)
        caller = request.state.caller
        if caller.machine_id is not None and (op is None or op.get("machineId") != caller.machine_id):
            raise Forbidden()
        if op is None:
            return JSONResponse({"error": "not_found"}, status_code=404)
        return op

    return api
