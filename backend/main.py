"""BankAssist AI - PostgreSQL banking simulation."""

from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from typing import Literal
import os
import re
import secrets
import logging
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formataddr

import agent
from rag import initialize_policies, retrieve_policies, generate_answer
import psycopg
from psycopg.rows import dict_row
from dotenv import load_dotenv
from starlette.concurrency import run_in_threadpool
from fastapi import Request, BackgroundTasks, Cookie, Depends, FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from pwdlib import PasswordHash

load_dotenv(Path(__file__).with_name(".env"))

APP_ENV = os.getenv("APP_ENV", "development").lower()
SESSION_COOKIE = "bankassist_session"
SESSION_HOURS = 4
COOKIE_SECURE = APP_ENV == "production"
COOKIE_SAMESITE = os.getenv("COOKIE_SAMESITE", "lax").lower()

if COOKIE_SAMESITE not in {"lax", "strict", "none"}:
    raise RuntimeError("Invalid COOKIE_SAMESITE setting")

if COOKIE_SAMESITE == "none" and not COOKIE_SECURE:
    raise RuntimeError("SameSite=None requires HTTPS")

FRONTEND_ORIGINS = [
    origin.strip().rstrip("/")
    for origin in os.getenv(
        "FRONTEND_ORIGINS",
        "http://127.0.0.1:5173,http://localhost:5173"
    ).split(",")
    if origin.strip()
]

if APP_ENV == "production" and not os.getenv("FRONTEND_ORIGINS"):
    raise RuntimeError("Set FRONTEND_ORIGINS for production")

REQUEST_DEPARTMENTS = {
    "Debit Card Replacement": "Card Operations",
    "Cheque Book": "Cheque Operations",
    "Bank Statement": "Customer Service"
}

ALLOWED_TRANSITIONS = {
    "Submitted": {"Pending Verification", "Rejected"},
    "Pending Verification": {"Verified", "Rejected"},
    "Verified": {"Approved", "Rejected"},
    "Approved": {"Processing"},
    "Processing": {"Completed"},
    "Completed": set(),
    "Rejected": set()
}

password_hasher = PasswordHash.recommended()


@contextmanager
def database():
    url = os.getenv("DATABASE_URL")

    if url:
        connection = psycopg.connect(
            url,
            row_factory=dict_row,
            connect_timeout=10
        )
    else:
        connection = psycopg.connect(
            host=os.getenv("PGHOST", "localhost"),
            port=os.getenv("PGPORT", "5432"),
            dbname=os.getenv("PGDATABASE", "bankassist_ai"),
            user=os.getenv("PGUSER", "postgres"),
            password=os.getenv("PGPASSWORD"),
            row_factory=dict_row,
            connect_timeout=10
        )

    with connection:
        yield connection


def init_sessions_table():
    with database() as connection:
        connection.execute("""
            CREATE TABLE IF NOT EXISTS auth_sessions (
                token_hash CHAR(64) PRIMARY KEY,
                user_id BIGINT NOT NULL
                    REFERENCES users(id) ON DELETE CASCADE,
                expires_at TIMESTAMPTZ NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        """)

        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires
            ON auth_sessions (expires_at)
        """)

        # A review belongs to one login. Logout or session removal clears it.
        connection.execute("""
            CREATE TABLE IF NOT EXISTS request_reviews (
                token_hash CHAR(64) PRIMARY KEY,
                session_hash CHAR(64) NOT NULL REFERENCES auth_sessions(token_hash)
                    ON DELETE CASCADE,
                request_type TEXT NOT NULL,
                department TEXT NOT NULL,
                expires_at TIMESTAMPTZ NOT NULL,
                request_id BIGINT
            )
        """)
        connection.execute("""
            CREATE INDEX IF NOT EXISTS idx_request_reviews_session
                ON request_reviews (session_hash)
        """)


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_sessions_table()

    with database() as connection:
        initialize_policies(connection)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS policy_pdf_imports (
                digest TEXT PRIMARY KEY, filename TEXT UNIQUE NOT NULL
            )
        """)

    yield


app = FastAPI(
    title="BankAssist AI - PostgreSQL API",
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=FRONTEND_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PATCH"],
    allow_headers=["Content-Type"]
)


class LoginBody(BaseModel):
    email: str = Field(min_length=5, max_length=200)
    password: str = Field(min_length=1, max_length=200)
    portal: Literal["customer", "employee", "admin"]


Service = Literal["Debit Card Replacement", "Cheque Book", "Bank Statement"]


class AgentBody(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    message: str = Field(min_length=2, max_length=500)
    pending: Service | None = None


class PrepareBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_type: Service


class ReviewBody(PrepareBody):
    review_token: str = Field(min_length=43, max_length=43, pattern=r"^[A-Za-z0-9_-]+$")


class CreateRequestBody(ReviewBody):
    confirmed: StrictBool


class UpdateStatusBody(BaseModel):
    status: Literal[
        "Pending Verification",
        "Verified",
        "Approved",
        "Processing",
        "Completed",
        "Rejected"
    ]


# Display legacy labels without changing any saved records.
def _clean_label(value):
    if not isinstance(value, str):
        return value
    text = re.sub(
        r"^\s*(?:\[demo\]|demo(?=\s|$))\s*",
        "", value, count=1, flags=re.I
    )
    return text[:1].upper() + text[1:] if text != value else value


def _display_name(name, email):
    labels = {
        "customer@bankassist.example": "Customer",
        "cards@bankassist.example": "Card Officer",
        "cheques@bankassist.example": "Cheque Officer",
        "service@bankassist.example": "Service Officer",
        "admin@bankassist.example": "Administrator",
    }
    label = labels.get(email)
    return label if label and name == f"Demo {label}" else name


def public_user(row):
    return {
        "id": row["id"],
        "full_name": _display_name(row["full_name"], row["email"]),
        "email": row["email"],
        "role": row["role"],
        "department": row["department"]
    }


def logged_in_user(
    bankassist_session: str | None = Cookie(default=None)
):
    if not bankassist_session:
        raise HTTPException(
            status_code=401,
            detail="Please sign in first."
        )

    token_hash = sha256(
        bankassist_session.encode()
    ).hexdigest()

    with database() as connection:
        row = connection.execute("""
            SELECT u.*
            FROM auth_sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = %s
            AND s.expires_at > NOW()
            AND u.is_active = TRUE
        """, (token_hash,)).fetchone()

    if not row:
        raise HTTPException(
            status_code=401,
            detail="Session expired. Please sign in again."
        )

    return public_user(row)


def require_role(role):
    def check(user=Depends(logged_in_user)):
        if user["role"] != role:
            raise HTTPException(
                status_code=403,
                detail="Access denied."
            )
        return user

    return check


# Only server-configured department inboxes can receive notifications.
MAIL_ROUTES = {
    "Card Operations": "CARD_OPERATIONS_EMAIL",
    "Cheque Operations": "CHEQUE_OPERATIONS_EMAIL",
    "Customer Service": "CUSTOMER_SERVICE_EMAIL",
}
mail_log = logging.getLogger("uvicorn.error.bankassist.mail")


def mail_enabled():
    return os.getenv("EMAIL_ENABLED", "false").strip().lower() == "true"


def send_department_email(request_id, service, department):
    """One best-effort attempt after commit. Never log addresses or credentials."""
    if not mail_enabled():
        return
    ticket = f"BA-{request_id:04d}"
    try:
        sender = os.getenv("SMTP_USERNAME", "").strip()
        recipient = os.getenv(MAIL_ROUTES[department], "").strip()
        password = os.getenv("SMTP_PASSWORD", "").strip()
        if (not re.fullmatch(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+", sender)
                or not re.fullmatch(r"[A-Za-z0-9._%+-]+@gmail\.com", recipient, re.I)
                or not password or REQUEST_DEPARTMENTS.get(service) != department):
            mail_log.warning("Gmail skipped %s. Check department address and configuration.", ticket)
            return
        if (os.getenv("SMTP_HOST", "smtp.gmail.com").strip().lower() != "smtp.gmail.com"
                or os.getenv("SMTP_PORT", "587").strip() != "587"):
            mail_log.warning("Gmail skipped %s. Expected smtp.gmail.com on port 587.", ticket)
            return

        message = EmailMessage()
        message["From"] = formataddr((os.getenv("SMTP_FROM_NAME", "BankAssist AI"), sender))
        message["To"] = recipient
        message["Subject"] = f"[BankAssist AI] {ticket} | {department}"
        message.set_content(
            f"New simulated service request {ticket}\n"
            f"Department: {department}\nService: {service}\n"
            "Open the staff portal to check the current status and verify the request.\n"
            "This is a training notification. No real banking action has been taken."
        )
        with smtplib.SMTP("smtp.gmail.com", 587, timeout=15) as smtp:
            smtp.starttls(context=ssl.create_default_context())
            smtp.login(sender, password)
            smtp.send_message(message, from_addr=sender, to_addrs=[recipient])
            mail_log.info("Gmail accepted %s for %s", ticket, department)
    except Exception as exc:
        mail_log.error("Gmail attempt error for %s (%s). Check the inbox. Ticket retained.",
                       ticket, type(exc).__name__)


def queue_department_notification(
    connection,
    request_id,
    request_type,
    department
):
    connection.execute("""
        INSERT INTO demo_email_outbox
        (request_id, department, subject, message)
        VALUES (%s, %s, %s, %s)
    """, (
        request_id,
        department,
        f"{request_type} - Ticket #{request_id}",
        f"Review the {request_type} request for ticket #{request_id} "
        "in the staff portal. This is a simulated service request."
    ))


@app.get("/api/health")
def health():
    with database() as connection:
        connection.execute("SELECT 1")

    return {
        "status": "ok",
        "database": "postgresql",
        "mode": "simulation"
    }


@app.get("/api/public/services")
def public_services():
    return [
        {"name": name, "department": department}
        for name, department in REQUEST_DEPARTMENTS.items()
    ]


@app.post("/api/login")
def login(body: LoginBody, response: Response):
    with database() as connection:
        user = connection.execute("""
            SELECT *
            FROM users
            WHERE LOWER(email) = %s
        """, (body.email.strip().lower(),)).fetchone()

        if (
            not user
            or not user["is_active"]
            or user["role"] != body.portal
        ):
            raise HTTPException(
                status_code=401,
                detail="Invalid email, password, or portal."
            )

        try:
            valid = password_hasher.verify(
                body.password,
                user["password_hash"]
            )
        except (ValueError, TypeError):
            valid = False

        if not valid:
            raise HTTPException(
                status_code=401,
                detail="Invalid email, password, or portal."
            )

        token = secrets.token_urlsafe(32)
        token_hash = sha256(token.encode()).hexdigest()

        expires_at = (
            datetime.now(timezone.utc)
            + timedelta(hours=SESSION_HOURS)
        )

        connection.execute("""
            DELETE FROM auth_sessions
            WHERE expires_at <= NOW()
        """)

        connection.execute("""
            INSERT INTO auth_sessions
            (token_hash, user_id, expires_at)
            VALUES (%s, %s, %s)
        """, (
            token_hash,
            user["id"],
            expires_at
        ))

    response.set_cookie(
        key=SESSION_COOKIE,
        value=token,
        httponly=True,
        secure=COOKIE_SECURE,
        samesite=COOKIE_SAMESITE,
        max_age=SESSION_HOURS * 3600,
        path="/"
    )

    return {"user": public_user(user)}


@app.post("/api/logout")
def logout(
    response: Response,
    bankassist_session: str | None = Cookie(default=None)
):
    if bankassist_session:
        token_hash = sha256(
            bankassist_session.encode()
        ).hexdigest()

        with database() as connection:
            connection.execute("""
                DELETE FROM auth_sessions
                WHERE token_hash = %s
            """, (token_hash,))

    response.delete_cookie(
        key=SESSION_COOKIE,
        path="/",
        secure=COOKIE_SECURE,
        samesite=COOKIE_SAMESITE
    )

    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(logged_in_user)):
    return {"user": user}


@app.get("/api/requests")
def list_requests(user=Depends(logged_in_user)):
    sql = """
        SELECT r.*, u.full_name AS customer_name,
               (u.email = 'customer@bankassist.example') AS is_placeholder_customer
        FROM service_requests r
        JOIN users u ON u.id = r.customer_id
    """

    params = ()

    if user["role"] == "customer":
        sql += " WHERE r.customer_id = %s"
        params = (user["id"],)

    elif user["role"] == "employee":
        sql += " WHERE r.assigned_department = %s"
        params = (user["department"],)

    elif user["role"] != "admin":
        raise HTTPException(
            status_code=403,
            detail="Access denied."
        )

    sql += " ORDER BY r.id DESC"

    with database() as connection:
        rows = connection.execute(
            sql, params
        ).fetchall()

    for row in rows:
        if row.pop("is_placeholder_customer"):
            row["customer_name"] = _display_name(
                row["customer_name"], "customer@bankassist.example"
            )

    return {"requests": rows}


def public_sources(rows):
    return [{"title": row["title"], "excerpt": row["content"][:250]} for row in rows]


@app.post("/api/agent")
def customer_agent(body: AgentBody, response: Response, user=Depends(require_role("customer"))):
    response.headers["Cache-Control"] = "no-store"
    decision = agent.plan(body.message, body.pending, REQUEST_DEPARTMENTS)
    if decision["kind"] in agent.READS:
        with database() as connection:
            return agent.read_tool(connection, user["id"], decision)
    if decision["kind"] == "offer" and decision["service"] == agent.SERVICES["card"]:
        with database() as connection:
            policies = retrieve_policies(connection, "lost debit card security")
        decision["sources"] = public_sources(
            p for p in policies if p["title"] in {"Lost or Damaged Debit Card", "Account Security"}
        )
    return decision


def review_session(
    response: Response,
    bankassist_session: str | None = Cookie(default=None),
    user=Depends(require_role("customer"))
):
    response.headers["Cache-Control"] = "no-store"
    return user["id"], sha256(bankassist_session.encode()).hexdigest()


def lock_session(connection, session):
    # Serialize prepare, cancel and confirm for this session, including two tabs.
    row = connection.execute("""
        SELECT s.user_id FROM auth_sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.user_id = %s AND s.token_hash = %s AND s.expires_at > NOW()
          AND u.role = 'customer' AND u.is_active = TRUE
        FOR UPDATE OF s
    """, session).fetchone()
    if not row:
        raise HTTPException(401, "Please sign in again.")


@app.post("/api/requests/prepare")
def prepare_request(body: PrepareBody, session=Depends(review_session)):
    _, session_hash = session
    token = secrets.token_urlsafe(32)
    digest = sha256(token.encode()).hexdigest()
    department = REQUEST_DEPARTMENTS[body.request_type]
    with database() as connection:
        lock_session(connection, session)
        connection.execute("""
            DELETE FROM request_reviews WHERE session_hash = %s
            AND (request_id IS NULL OR expires_at <= NOW())
        """, (session_hash,))
        row = connection.execute("""
            INSERT INTO request_reviews
                (token_hash, session_hash, request_type, department, expires_at)
            VALUES (%s, %s, %s, %s, NOW() + INTERVAL '10 minutes')
            RETURNING expires_at
        """, (digest, session_hash, body.request_type, department)).fetchone()
    return {
        "request_type": body.request_type,
        "department": department,
        "review_token": token,
        "expires_at": row["expires_at"]
    }


def get_review(connection, session, body):
    lock_session(connection, session)
    digest = sha256(body.review_token.encode()).hexdigest()
    row = connection.execute("""
        SELECT token_hash, request_id, department FROM request_reviews
        WHERE token_hash = %s AND session_hash = %s AND request_type = %s
          AND expires_at > clock_timestamp()
        FOR UPDATE
    """, (digest, session[1], body.request_type)).fetchone()
    if not row or row["department"] != REQUEST_DEPARTMENTS[body.request_type]:
        raise HTTPException(409, "This review is no longer valid. Check My requests before starting again.")
    return row


@app.post("/api/requests/cancel")
def cancel_review(body: ReviewBody, session=Depends(review_session)):
    with database() as connection:
        review = get_review(connection, session, body)
        if review["request_id"] is not None:
            raise HTTPException(409, "This ticket was submitted. Check My requests for its status.")
        connection.execute("DELETE FROM request_reviews WHERE token_hash = %s",
                           (review["token_hash"],))
    return {"cancelled": True}


@app.post("/api/requests", status_code=201)
def create_request(body: CreateRequestBody, response: Response, background: BackgroundTasks,
                   session=Depends(review_session)):
    if not body.confirmed:
        raise HTTPException(422, "Explicit confirmation is required.")
    customer_id, _ = session
    with database() as connection:
        review = get_review(connection, session, body)
        department = review["department"]
        request_id = review["request_id"]
        first_submission = request_id is None
        if first_submission:
            result = connection.execute("""
                INSERT INTO service_requests
                    (customer_id, request_type, assigned_department, status)
                VALUES (%s, %s, %s, 'Submitted') RETURNING id
            """, (customer_id, body.request_type, department)).fetchone()
            request_id = result["id"]
            connection.execute("""
                INSERT INTO audit_events (request_id, actor_id, action)
                VALUES (%s, %s, 'Submitted')
            """, (request_id, customer_id))
            queue_department_notification(connection, request_id, body.request_type, department)
            connection.execute("""
                UPDATE request_reviews SET request_id = %s WHERE token_hash = %s
            """, (request_id, review["token_hash"]))
            status = "Submitted"
        else:
            # If the response was lost, return the original ticket on retry.
            response.status_code = 200
            record = connection.execute("""
                SELECT status FROM service_requests WHERE id = %s AND customer_id = %s
            """, (request_id, customer_id)).fetchone()
            if not record:
                raise HTTPException(409, "Check My requests before starting again.")
            status = record["status"]
    # The ticket, audit event and internal notification have all committed.
    if first_submission and mail_enabled():
        background.add_task(send_department_email, request_id, body.request_type, department)
    return {
        "id": request_id, "status": status, "department": department,
        "request_type": body.request_type,
        "message": "Service request submitted. The department has an internal notification."
    }


@app.patch("/api/requests/{request_id}/status")
def change_request_status(
    request_id: int,
    body: UpdateStatusBody,
    user=Depends(require_role("employee"))
):
    with database() as connection:
        row = connection.execute("""
            SELECT *
            FROM service_requests
            WHERE id = %s
            FOR UPDATE
        """, (request_id,)).fetchone()

        if (
            not row
            or row["assigned_department"] != user["department"]
        ):
            raise HTTPException(
                status_code=404,
                detail="Request not found in your department."
            )

        allowed = ALLOWED_TRANSITIONS.get(
            row["status"], set()
        )

        if body.status not in allowed:
            raise HTTPException(
                status_code=400,
                detail="This status change is not permitted."
            )

        connection.execute("""
            UPDATE service_requests
            SET status = %s, updated_at = NOW()
            WHERE id = %s
        """, (
            body.status,
            request_id
        ))

        connection.execute("""
            INSERT INTO audit_events
            (request_id, actor_id, action)
            VALUES (%s, %s, %s)
        """, (
            request_id,
            user["id"],
            body.status
        ))

    return {
        "id": request_id,
        "status": body.status,
        "message": "Request status updated."
    }


@app.get("/api/outbox")
def department_outbox(
    user=Depends(require_role("employee"))
):
    with database() as connection:
        rows = connection.execute("""
            SELECT *
            FROM demo_email_outbox
            WHERE department = %s
            ORDER BY id DESC
        """, (user["department"],)).fetchall()

    for row in rows:
        row["subject"] = _clean_label(row["subject"])
        row["message"] = _clean_label(row["message"])

    return {
        "emails": rows,
        "delivery": "SIMULATED - no emails are sent"
    }


@app.get("/api/customer/overview")
def customer_overview(
    user=Depends(require_role("customer"))
):
    with database() as connection:

        accounts = connection.execute("""
            SELECT
                id,
                RIGHT(account_number, 4) AS last_four,
                account_type,
                balance,
                status
            FROM accounts
            WHERE customer_id = %s
            ORDER BY id
        """, (user["id"],)).fetchall()

        transactions = connection.execute("""
            SELECT
                t.id,
                t.transaction_type,
                t.amount,
                t.description,
                t.created_at,
                RIGHT(a.account_number, 4) AS account_last_four
            FROM transactions t
            JOIN accounts a ON a.id = t.account_id
            WHERE a.customer_id = %s
            ORDER BY t.created_at DESC, t.id DESC
            LIMIT 20
        """, (user["id"],)).fetchall()

    for row in transactions:
        row["description"] = _clean_label(row["description"])

    return {
        "accounts": accounts,
        "transactions": transactions
    }


# Only publish approved public material. The original file is never persisted.
PDF_LIMIT = 5 * 1024 * 1024


def index_policy_pdf(data, name):
    from io import BytesIO
    from pypdf import PdfReader

    chunks = []
    total = 0
    try:
        reader = PdfReader(BytesIO(data))
        if reader.is_encrypted:
            raise HTTPException(422, "Upload an unencrypted PDF.")
        if len(reader.pages) > 100:
            raise HTTPException(413, "The limit is 100 pages.")
        for number, page in enumerate(reader.pages, 1):
            text = " ".join((page.extract_text() or "").replace("\x00", " ").split())
            total += len(text)
            if total > 300000:
                raise HTTPException(413, "PDF text exceeds 300,000 characters.")
            part = 1
            while text:
                end = len(text)
                if end > 1200:
                    end = text.rfind(" ", 850, 1201)
                    if end < 0:
                        end = 1200
                chunks.append((f"{name} · page {number} · part {part}", text[:end]))
                if end == len(text):
                    break
                start = text.find(" ", end - 150, end)
                text = text[start + 1 if start >= 0 else end:].strip()
                part += 1
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(422, "Unable to read this PDF. Export a fresh text PDF.") from None
    if not chunks:
        raise HTTPException(422, "No readable text. Choose a PDF with selectable text.")
    with database() as connection:
        saved = connection.execute("""
            INSERT INTO policy_pdf_imports (digest, filename)
            VALUES (%s, %s) ON CONFLICT DO NOTHING RETURNING filename
        """, (sha256(data).hexdigest(), name.casefold())).fetchone()
        if not saved:
            raise HTTPException(409, "This PDF or filename is already indexed.")
        with connection.cursor() as cursor:
            cursor.executemany("INSERT INTO banking_policies (title, content) VALUES (%s, %s)", chunks)
    return {"filename": name, "chunks": len(chunks), "pages": len(reader.pages),
            "indexed_pages": len(set(title.rsplit(" · ", 1)[0] for title, _ in chunks))}


@app.post("/api/admin/policies/pdf", status_code=201)
async def upload_policy_pdf(request: Request, filename: str, user=Depends(require_role("admin"))):
    name = " ".join(filename.split())
    if not re.fullmatch(r"[\w][\w .()\-]{0,115}\.pdf", name, re.I):
        raise HTTPException(400, "Use a simple filename such as Branch hours.pdf.")
    if request.headers.get("content-type", "").split(";")[0].lower() != "application/pdf":
        raise HTTPException(415, "Select a PDF file.")
    data = bytearray()
    async for block in request.stream():
        if len(data) + len(block) > PDF_LIMIT:
            raise HTTPException(413, "Choose a PDF up to 5 MB.")
        data.extend(block)
    if not data.startswith(b"%PDF-"):
        raise HTTPException(415, "The file is not a PDF.")
    return await run_in_threadpool(index_policy_pdf, bytes(data), name)


class ChatBody(BaseModel):
    message: str = Field(min_length=2, max_length=500)


@app.post("/api/chat")
def banking_chat(body: ChatBody):
    if len(body.message.strip()) < 2:
        raise HTTPException(422, "Please enter a question.")
    if agent.sensitive(body.message):
        raise HTTPException(400, "Please leave out credentials and full account or card numbers.")
    with database() as connection:
        sources = retrieve_policies(connection, body.message)

    if not sources:
        return {
            "answer": "I could not find this information in the available banking policies.",
            "sources": [],
            "mode": "no_match"
        }

    # Older policy rows can still contain the initial setup wording.
    for item in sources:
        text = item["content"]
        body_text = re.sub(
            r"^(?:For|In) this fictional bank demo,\s+",
            "", text, count=1, flags=re.I
        )
        if body_text != text:
            item["content"] = body_text[:1].upper() + body_text[1:]

    try:
        answer = generate_answer(body.message, sources)
    except RuntimeError as exc:
        raise HTTPException(
            status_code=503,
            detail=str(exc)
        ) from exc

    answer = re.sub(r"\bfictional bank demo\b", "fictional bank", answer, flags=re.I)
    answer = re.sub(
        r"\bdemo(?=\s+(?:account|bank|customer|card|portal|system)s?\b)",
        lambda m: "Simulated" if m[0][0].isupper() else "simulated",
        answer, flags=re.I
    )

    answer = agent.policy_wording(answer, sources, body.message)
    return {
        "answer": answer,
        "sources": public_sources(sources),
        "mode": "rag"
    }
