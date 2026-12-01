from fastapi import FastAPI, Request, Response

app = FastAPI()
writes: list[dict] = []
next_product_id = 1000


@app.post("/reset")
def reset() -> dict:
    global next_product_id
    writes.clear()
    next_product_id = 1000
    return {"status": "reset"}


@app.get("/writes")
def list_writes() -> dict:
    return {"writes": writes}


@app.get("/wp-json/wc/v3/products")
def list_products(sku: str | None = None) -> list[dict]:
    products = [
        {"id": write["id"], "permalink": f"http://127.0.0.1:9000/product/{write['id']}", **write["payload"]}
        for write in writes
        if write.get("entity") == "product" and write.get("operation") == "create"
    ]
    return [product for product in products if sku is None or product.get("sku") == sku]


@app.get("/wp-json/wc/v3/orders")
def list_orders(response: Response) -> list[dict]:
    response.headers["X-WP-Total"] = "0"
    response.headers["X-WP-TotalPages"] = "0"
    return []


@app.api_route("/wp-json/wc/v3/products/{product_id}", methods=["PUT", "PATCH"])
async def update_product(product_id: int, request: Request) -> dict:
    payload = await request.json()
    writes.append({"entity": "product", "id": product_id, "payload": payload})
    return {"id": product_id, **payload}


@app.post("/wp-json/wc/v3/products")
async def create_product(request: Request) -> dict:
    global next_product_id
    payload = await request.json()
    product_id = next_product_id
    next_product_id += 1
    writes.append({"entity": "product", "id": product_id, "operation": "create", "payload": payload})
    return {"id": product_id, "permalink": f"http://127.0.0.1:9000/product/{product_id}", **payload}


@app.api_route("/wp-json/wc/v3/products/{product_id}/variations/{variation_id}", methods=["PUT", "PATCH"])
async def update_variation(product_id: int, variation_id: int, request: Request) -> dict:
    payload = await request.json()
    writes.append({"entity": "variation", "id": variation_id, "product_id": product_id, "payload": payload})
    return {"id": variation_id, "parent_id": product_id, **payload}


@app.api_route("/wp-json/wc/v3/orders/{order_id}", methods=["PUT", "PATCH"])
async def update_order(order_id: int, request: Request) -> dict:
    payload = await request.json()
    writes.append({"entity": "order", "id": order_id, "payload": payload})
    return {"id": order_id, **payload}
