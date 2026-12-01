"""The public FastAPI route seam runs after normal dependency/model serialization."""
import json

from fastapi import HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import FileResponse, RedirectResponse, StreamingResponse

from app.services.response_contracts import OutputKind, project_tree

PRIVATE_CACHE = "private, no-store"
SAFE_ERROR = "Inventory request could not be completed."
BODY_VALIDATORS = ("etag", "content-md5", "digest", "content-digest", "repr-digest", "last-modified")


def _private(response):
    response.headers["Cache-Control"] = PRIVATE_CACHE
    return response


def _drop_body_validators(response):
    for header in BODY_VALIDATORS:
        if header in response.headers:
            del response.headers[header]


def _restricted_error(status, policy, content, headers=None):
    status = status if 400 <= status < 600 else 500
    try:
        safe = project_tree(content, policy.error_tree) if policy and policy.error_tree else {"detail": SAFE_ERROR}
    except (ValueError, TypeError, OverflowError):
        safe = {"detail": SAFE_ERROR}
    headers = {key: value for key, value in (headers or {}).items()
               if key.lower() not in (*BODY_VALIDATORS, "content-length", "content-type", "content-encoding", "transfer-encoding", "location")}
    response = JSONResponse(status_code=status, content=safe, headers=headers)
    return _private(response)


def _project_response(request, response, context):
    policy, finance = context
    if policy.boundary != "browser" or policy.output_kind == OutputKind.REDIRECT:
        return _private(response)
    if policy.output_kind == OutputKind.FILE:
        if not finance:
            if response.status_code >= 400:
                return _restricted_error(response.status_code, None, None)
            # The explicitly classified nonfinancial exports are CSV contracts.
            if isinstance(response, RedirectResponse) or response.headers.get("content-type", "").split(";", 1)[0] != "text/csv":
                return _restricted_error(500, None, None)
        return _private(response)
    if policy.output_kind == OutputKind.EMPTY:
        if finance:
            return _private(response)
        response.body = b""
        if "content-length" in response.headers:
            del response.headers["content-length"]
        _drop_body_validators(response)
        return _private(response)
    if (policy.output_kind != OutputKind.JSON
            or isinstance(response, (StreamingResponse, FileResponse, RedirectResponse))
            or 300 <= response.status_code < 400
            or response.headers.get("content-encoding", "identity") != "identity"
            or not isinstance(getattr(response, "body", None), (bytes, memoryview))):
        return _restricted_error(500, None, None)
    if response.status_code == 204:
        if finance:
            return _private(response)
        response.body = b""
        if "content-length" in response.headers:
            del response.headers["content-length"]
        _drop_body_validators(response)
        return _private(response)
    if response.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        return _restricted_error(500, None, None)
    if finance:
        return _private(response)
    try:
        body = json.loads(bytes(response.body))
        if response.status_code >= 400:
            body = project_tree(body, policy.error_tree) if policy.error_tree else {"detail": SAFE_ERROR}
        else:
            body = project_tree(body, policy.restricted_tree)
        encoded = JSONResponse(body).body
    except (ValueError, TypeError, UnicodeError, OverflowError):
        return _restricted_error(500, None, None)
    response.body = encoded
    response.headers["Content-Length"] = str(len(encoded))
    if request.method == "HEAD":
        response.body = b""
    _drop_body_validators(response)
    return _private(response)


class InventoryAPIRoute(APIRoute):
    def get_route_handler(self):
        ordinary_handler = super().get_route_handler()

        async def inventory_handler(request: Request):
            try:
                response = await ordinary_handler(request)
            except (StarletteHTTPException, RequestValidationError) as error:
                context = getattr(request.state, "inventory_response_context", None)
                if not context or context[0].boundary != "browser" or context[1]:
                    if context and isinstance(error, StarletteHTTPException):
                        error.headers = {**(error.headers or {}), "Cache-Control": PRIVATE_CACHE}
                    raise
                if isinstance(error, RequestValidationError):
                    # Validation messages, input and ctx can contain submitted or stored values.
                    return _restricted_error(422, None, None)
                return _restricted_error(error.status_code, context[0], {"detail": error.detail}, error.headers)
            context = getattr(request.state, "inventory_response_context", None)
            if context:
                return _project_response(request, response, context)
            if getattr(request.app.state, "inventory_os_mode", False):
                raise HTTPException(403, "Inventory response contract is not authorized.")
            return response

        return inventory_handler
