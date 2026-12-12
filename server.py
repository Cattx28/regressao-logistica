from __future__ import annotations

import json
import math
import os
import re
import signal
import sys
import threading
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent
DATA_FILE = Path(os.environ.get("DATA_FILE", str(BASE_DIR / "dados.txt"))).resolve()

STATIC_FILES: dict[str, tuple[str, str]] = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
}

LINE_PATTERN = re.compile(
    r"^\s*[-*]?\s*([A-Za-z0-9_-]+)\s*:\s*([+-]?\d+(?:[.,]\d+)?)\s*(?:°\s*C|C)?\s*->\s*([01])\s*$",
    re.IGNORECASE,
)

_model_cache: dict[str, Any] = {"version": None, "payload": None}
_cache_lock = threading.Lock()


def sigmoid(z: float) -> float:
    if z >= 0:
        if z > 500:
            return 1.0
        return 1.0 / (1.0 + math.exp(-z))
    if z < -500:
        return 0.0
    ez = math.exp(z)
    return ez / (1.0 + ez)


def parse_dados_file(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        raise FileNotFoundError(f"Arquivo '{path.name}' não encontrado.")

    points: list[dict[str, Any]] = []
    text = path.read_text(encoding="utf-8")
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = LINE_PATTERN.match(line)
        if not match:
            continue
        motor_id = match.group(1)
        temp_val = float(match.group(2).replace(",", "."))
        failed = int(match.group(3))
        points.append({"id": motor_id, "x": temp_val, "y": failed})

    return points


def _newton_fit(
    xs: list[float],
    ys: list[int],
    l2_penalty: float = 0.0,
    max_iter: int = 100,
) -> tuple[float, float, bool]:
    a = 0.0
    b = 0.0
    for _ in range(max_iter):
        g_a = -l2_penalty * a
        g_b = 0.0
        h_aa = l2_penalty
        h_ab = 0.0
        h_bb = 0.0

        for x, y in zip(xs, ys):
            p = sigmoid(a * x + b)
            w = p * (1.0 - p)
            diff = y - p
            g_a += diff * x
            g_b += diff
            h_aa += w * x * x
            h_ab += w * x
            h_bb += w

        det = h_aa * h_bb - h_ab * h_ab
        if abs(det) < 1e-18:
            return a, b, False

        d_a = (h_bb * g_a - h_ab * g_b) / det
        d_b = (-h_ab * g_a + h_aa * g_b) / det
        a += d_a
        b += d_b

        if abs(a) > 1e4 or abs(b) > 1e5:
            return a, b, False

        if abs(d_a) < 1e-12 and abs(d_b) < 1e-12:
            return a, b, True

    return a, b, False


def fit_logistic_regression(points: list[dict[str, Any]]) -> dict[str, Any]:
    if len(points) < 2:
        raise ValueError("São necessários pelo menos 2 registros válidos em dados.txt.")

    ys = [int(pt["y"]) for pt in points]
    if len(set(ys)) < 2:
        raise ValueError("dados.txt precisa conter ao menos um caso sem falha (0) e um com falha (1).")

    xs = [float(pt["x"]) for pt in points]
    if max(xs) == min(xs):
        raise ValueError("As temperaturas em dados.txt não podem ser todas iguais.")

    # Primeiro tenta MLE exato (sem regularização)
    a, b, converged = _newton_fit(xs, ys, l2_penalty=0.0)
    regularized = False

    # Caso os dados sejam linearmente separáveis, aplica regularização L2 leve em x padronizado
    if not converged or abs(a) > 50:
        mean_x = sum(xs) / len(xs)
        std_x = math.sqrt(sum((x - mean_x) ** 2 for x in xs) / len(xs)) or 1.0
        xs_std = [(x - mean_x) / std_x for x in xs]
        a_std, b_std, _ = _newton_fit(xs_std, ys, l2_penalty=1e-2, max_iter=200)
        a = a_std / std_x
        b = b_std - (a_std * mean_x) / std_x
        regularized = True

    cut_temp = (-b / a) if abs(a) > 1e-12 else None

    return {
        "a": a,
        "b": b,
        "cutTemp": cut_temp,
        "regularized": regularized,
    }


def get_dynamic_model_payload() -> dict[str, Any]:
    if not DATA_FILE.exists():
        raise FileNotFoundError("Arquivo dados.txt não encontrado na pasta do projeto.")

    stat = DATA_FILE.stat()
    version = f"{stat.st_mtime_ns}-{stat.st_size}"

    with _cache_lock:
        if _model_cache["version"] == version and _model_cache["payload"] is not None:
            return _model_cache["payload"]

    points = parse_dados_file(DATA_FILE)
    model = fit_logistic_regression(points)

    payload = {
        "version": version,
        "updatedAt": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
        "points": points,
        "model": model,
    }
    with _cache_lock:
        _model_cache["version"] = version
        _model_cache["payload"] = payload
    return payload


class MotorAlertHandler(BaseHTTPRequestHandler):
    def _send_bytes(
        self,
        status: int,
        content_type: str,
        body: bytes,
        no_store: bool = False,
        send_body: bool = True,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if no_store:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.end_headers()
        if send_body:
            self.wfile.write(body)

    def _send_json(self, status: int, data: dict[str, Any], send_body: bool = True) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", body, no_store=True, send_body=send_body)

    def _handle_request(self, send_body: bool = True) -> None:
        route = self.path.split("?", 1)[0]

        if route == "/health":
            self._send_json(HTTPStatus.OK, {"status": "ok"}, send_body=send_body)
            return

        if route == "/api/modelo":
            try:
                payload = get_dynamic_model_payload()
                self._send_json(HTTPStatus.OK, payload, send_body=send_body)
            except (FileNotFoundError, ValueError) as exc:
                with _cache_lock:
                    _model_cache["version"] = None
                    _model_cache["payload"] = None
                self._send_json(HTTPStatus.UNPROCESSABLE_ENTITY, {"error": str(exc)}, send_body=send_body)
            except Exception as exc:
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {"error": f"Erro ao processar dados.txt: {exc}"},
                    send_body=send_body,
                )
            return

        if route in STATIC_FILES:
            filename, content_type = STATIC_FILES[route]
            file_path = BASE_DIR / filename
            if not file_path.exists():
                self._send_bytes(
                    HTTPStatus.NOT_FOUND,
                    "text/plain; charset=utf-8",
                    f"Arquivo não encontrado: {filename}".encode("utf-8"),
                    send_body=send_body,
                )
                return
            self._send_bytes(
                HTTPStatus.OK,
                content_type,
                file_path.read_bytes(),
                no_store=True,
                send_body=send_body,
            )
            return

        self._send_bytes(
            HTTPStatus.NOT_FOUND,
            "text/plain; charset=utf-8",
            b"Rota nao encontrada.",
            send_body=send_body,
        )

    def do_GET(self) -> None:
        self._handle_request(send_body=True)

    def do_HEAD(self) -> None:
        self._handle_request(send_body=False)

    def log_message(self, format: str, *args: Any) -> None:
        # Log compacto para facilitar acompanhamento no terminal
        if args and ("/api/modelo" in str(args[0]) or "/health" in str(args[0])):
            return
        super().log_message(format, *args)


def main() -> None:
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", "8000"))

    server = ThreadingHTTPServer((host, port), MotorAlertHandler)

    def _shutdown_handler(signum: int, _frame: Any) -> None:
        print(f"\nSinal {signum} recebido. Encerrando servidor...", flush=True)
        threading.Thread(target=server.shutdown, daemon=True).start()

    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _shutdown_handler)

    print(f"Servidor escutando em {host}:{port}", flush=True)
    print(f"Acesso local: http://127.0.0.1:{port}", flush=True)
    print(f"Lendo dados dinamicamente de: {DATA_FILE}", flush=True)
    print("Altere e salve dados.txt para atualizar o modelo automaticamente.", flush=True)
    print("Pressione Ctrl+C para encerrar.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor encerrado.", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
