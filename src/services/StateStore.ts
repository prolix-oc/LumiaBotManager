import { Database } from 'bun:sqlite';
import type { MentionEvent, ResponseTurn } from '../models/types.js';

interface EventRow {
  payload_json: string;
}

interface TurnRow {
  turn_id: string;
  event_id: string;
  bot_id: string;
  status: ResponseTurn['status'];
  context_json: string;
  response_content: string | null;
  response_message_id: string | null;
  timeout_at: string;
  delivery_attempt_count: number;
  assigned_instance_id: string | null;
  last_delivery_at: string | null;
  lease_id: string | null;
  lease_expires_at: string | null;
  claimed_at: string | null;
  responded_at: string | null;
  response_ack_sent_at: string | null;
  response_ack_received_at: string | null;
}

function reviveDate(value?: string | null): Date | undefined {
  if (!value) {
    return undefined;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export class StateStore {
  private db: Database;

  constructor(filename: string = 'orchestrator_state.db') {
    this.db = new Database(filename);
    this.init();
  }

  private init(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS mention_events (
        event_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS response_turns (
        turn_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        context_json TEXT NOT NULL,
        response_content TEXT,
        response_message_id TEXT,
        timeout_at TEXT NOT NULL,
        delivery_attempt_count INTEGER NOT NULL DEFAULT 0,
        assigned_instance_id TEXT,
        last_delivery_at TEXT,
        lease_id TEXT,
        lease_expires_at TEXT,
        claimed_at TEXT,
        responded_at TEXT,
        response_ack_sent_at TEXT,
        response_ack_received_at TEXT,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);

    this.addColumnIfMissing('response_turns', 'lease_id', 'TEXT');
    this.addColumnIfMissing('response_turns', 'lease_expires_at', 'TEXT');
    this.addColumnIfMissing('response_turns', 'claimed_at', 'TEXT');

    this.db.run('CREATE INDEX IF NOT EXISTS idx_response_turns_event_id ON response_turns(event_id)');
    this.db.run('CREATE INDEX IF NOT EXISTS idx_response_turns_bot_status ON response_turns(bot_id, status)');
  }

  private addColumnIfMissing(tableName: string, columnName: string, columnDefinition: string): void {
    const row = this.db.query(
      `SELECT COUNT(*) as count FROM pragma_table_info('${tableName}') WHERE name = ?`
    ).get(columnName) as { count: number };

    if (row.count === 0) {
      this.db.run(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
    }
  }

  saveMentionEvent(event: MentionEvent): void {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(event);

    this.db.run(
      `INSERT INTO mention_events (event_id, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(event_id) DO UPDATE SET
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      [event.id, payloadJson, now, now]
    );
  }

  getMentionEvent(eventId: string): MentionEvent | undefined {
    const row = this.db.query('SELECT payload_json FROM mention_events WHERE event_id = ?').get(eventId) as EventRow | null;
    if (!row) {
      return undefined;
    }

    const payload = JSON.parse(row.payload_json) as MentionEvent;
    return {
      ...payload,
      timestamp: new Date(payload.timestamp),
    };
  }

  saveTurn(turn: ResponseTurn): void {
    const now = new Date().toISOString();

    this.db.run(
      `INSERT INTO response_turns (
         turn_id,
         event_id,
         bot_id,
         status,
         context_json,
         response_content,
         response_message_id,
         timeout_at,
         delivery_attempt_count,
         assigned_instance_id,
         last_delivery_at,
         lease_id,
         lease_expires_at,
         claimed_at,
         responded_at,
         response_ack_sent_at,
         response_ack_received_at,
         updated_at,
         created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(turn_id) DO UPDATE SET
         event_id = excluded.event_id,
         bot_id = excluded.bot_id,
         status = excluded.status,
         context_json = excluded.context_json,
         response_content = excluded.response_content,
         response_message_id = excluded.response_message_id,
         timeout_at = excluded.timeout_at,
         delivery_attempt_count = excluded.delivery_attempt_count,
         assigned_instance_id = excluded.assigned_instance_id,
         last_delivery_at = excluded.last_delivery_at,
         lease_id = excluded.lease_id,
         lease_expires_at = excluded.lease_expires_at,
         claimed_at = excluded.claimed_at,
         responded_at = excluded.responded_at,
         response_ack_sent_at = excluded.response_ack_sent_at,
         response_ack_received_at = excluded.response_ack_received_at,
         updated_at = excluded.updated_at`,
      [
        turn.id,
        turn.eventId,
        turn.botId,
        turn.status,
        JSON.stringify(turn.context),
        turn.responseContent ?? null,
        turn.responseMessageId ?? null,
        turn.timeoutAt.toISOString(),
        turn.deliveryAttemptCount ?? 0,
        turn.assignedInstanceId ?? null,
        turn.lastDeliveryAt?.toISOString() ?? null,
        turn.leaseId ?? null,
        turn.leaseExpiresAt?.toISOString() ?? null,
        turn.claimedAt?.toISOString() ?? null,
        turn.respondedAt?.toISOString() ?? null,
        turn.responseAckSentAt?.toISOString() ?? null,
        turn.responseAckReceivedAt?.toISOString() ?? null,
        now,
        now,
      ]
    );
  }

  incrementDeliveryAttempt(turnId: string, assignedInstanceId?: string): number {
    const row = this.db.query(
      'SELECT delivery_attempt_count FROM response_turns WHERE turn_id = ?'
    ).get(turnId) as { delivery_attempt_count: number } | null;
    const nextAttempt = (row?.delivery_attempt_count ?? 0) + 1;
    const now = new Date().toISOString();

    this.db.run(
      `UPDATE response_turns
       SET delivery_attempt_count = ?,
           assigned_instance_id = ?,
           last_delivery_at = ?,
           updated_at = ?
       WHERE turn_id = ?`,
      [nextAttempt, assignedInstanceId ?? null, now, now, turnId]
    );

    return nextAttempt;
  }

  getTurn(turnId: string): ResponseTurn | undefined {
    const row = this.db.query(
      `SELECT turn_id, event_id, bot_id, status, context_json, response_content, response_message_id,
              timeout_at, delivery_attempt_count, assigned_instance_id, last_delivery_at,
              lease_id, lease_expires_at, claimed_at,
              responded_at, response_ack_sent_at, response_ack_received_at
       FROM response_turns WHERE turn_id = ?`
    ).get(turnId) as TurnRow | null;

    if (!row) {
      return undefined;
    }

    return {
      id: row.turn_id,
      eventId: row.event_id,
      botId: row.bot_id,
      status: row.status,
      order: 0,
      context: JSON.parse(row.context_json),
      responseContent: row.response_content ?? undefined,
      responseMessageId: row.response_message_id ?? undefined,
      timeoutAt: new Date(row.timeout_at),
      deliveryAttemptCount: row.delivery_attempt_count,
      assignedInstanceId: row.assigned_instance_id ?? undefined,
      lastDeliveryAt: reviveDate(row.last_delivery_at),
      leaseId: row.lease_id ?? undefined,
      leaseExpiresAt: reviveDate(row.lease_expires_at),
      claimedAt: reviveDate(row.claimed_at),
      respondedAt: reviveDate(row.responded_at),
      responseAckSentAt: reviveDate(row.response_ack_sent_at),
      responseAckReceivedAt: reviveDate(row.response_ack_received_at),
    };
  }
}
