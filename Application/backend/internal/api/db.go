package api

// PostgreSQL: the connection, setting up the tables (database/schema.sql), and queries whose rows
// come back as JSON-ready objects.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"photo-sorter/backend/internal/config"
)

type database struct {
	pool   *pgxpool.Pool
	schema string

	mu    sync.Mutex
	ready bool
}

// querier is a pool, a connection or a transaction.
type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func newDatabase(c *config.Config) (*database, error) {
	quote := func(s string) string {
		return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(s) + "'"
	}
	pc, err := pgxpool.ParseConfig(fmt.Sprintf("host=%s port=%d dbname=%s user=%s password=%s sslmode=disable",
		quote(c.DBHost), c.DBPort, quote(c.DBName), quote(c.DBUser), quote(c.DBPassword)))
	if err != nil {
		return nil, fmt.Errorf("database settings: %w", err)
	}
	pc.MaxConns = 10
	pc.ConnConfig.ConnectTimeout = 3 * time.Second
	// no cached statements: the Python scripts can change tables while this server runs
	pc.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeDescribeExec
	pool, err := pgxpool.NewWithConfig(context.Background(), pc)
	if err != nil {
		return nil, err
	}
	return &database{pool: pool, schema: c.SchemaFile}, nil
}

// get returns the pool and brings the tables up to date once, on first use: schema.sql, then
// guest_schema.sql (the guest app's tables). Both can run any number of times, so existing data is never touched. When it fails (e.g. the
// database is not started yet) the next call tries again.
func (d *database) get(ctx context.Context) (*pgxpool.Pool, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.ready {
		return d.pool, nil
	}
	sql, err := os.ReadFile(d.schema)
	if err != nil {
		return nil, err
	}
	guestSQL, err := os.ReadFile(filepath.Join(filepath.Dir(d.schema), "guest_schema.sql"))
	if err != nil {
		return nil, err
	}
	conn, err := d.pool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	for _, script := range []string{string(sql), string(guestSQL)} {
		if _, err := conn.Conn().PgConn().Exec(ctx, script).ReadAll(); err != nil {
			return nil, err
		}
	}
	d.ready = true
	return d.pool, nil
}

// transaction runs fn as one transaction: all or nothing.
func transaction(ctx context.Context, pool *pgxpool.Pool, fn func(tx pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, pool, fn)
}

// query returns the rows as objects. Values are asked for as text and converted by decode.
func query(ctx context.Context, q querier, sql string, args ...any) ([]J, error) {
	rows, err := q.Query(ctx, sql, append([]any{pgx.QueryResultFormats{pgx.TextFormatCode}}, args...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []J{}
	for rows.Next() {
		row := J{}
		raw := rows.RawValues()
		for i, f := range rows.FieldDescriptions() {
			if raw[i] == nil {
				row[f.Name] = nil
			} else if row[f.Name], err = decode(f.DataTypeOID, string(raw[i])); err != nil {
				return nil, fmt.Errorf("column %s: %w", f.Name, err)
			}
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// one returns the first row, or nil when there is none.
func one(ctx context.Context, q querier, sql string, args ...any) (J, error) {
	rows, err := query(ctx, q, sql, args...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

func execSQL(ctx context.Context, q querier, sql string, args ...any) (int, error) {
	tag, err := q.Exec(ctx, sql, args...)
	return int(tag.RowsAffected()), err
}

// decode: whole numbers -> int, real -> float64, TIMESTAMP -> the plain string (no time zone
// shifting), TIMESTAMPTZ -> ISO string in UTC, json -> raw JSON, arrays -> slices, others -> string.
func decode(oid uint32, s string) (any, error) {
	switch oid {
	case 16:
		return s == "t", nil
	case 20, 21, 23:
		return strconv.Atoi(s)
	case 700, 701:
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return nil, nil // cannot be written as JSON
		}
		return f, nil
	case 114, 3802:
		return json.RawMessage(s), nil
	case 1184:
		for _, layout := range []string{"2006-01-02 15:04:05.999999999-07", "2006-01-02 15:04:05.999999999-07:00"} {
			if t, err := time.Parse(layout, s); err == nil {
				return isoTime(t), nil
			}
		}
		return s, nil
	case 1005, 1007, 1016:
		out := []int{}
		for _, e := range arrayItems(s) {
			n, err := strconv.Atoi(e)
			if err != nil {
				return nil, err
			}
			out = append(out, n)
		}
		return out, nil
	case 1021, 1022:
		out := []float64{}
		for _, e := range arrayItems(s) {
			f, err := strconv.ParseFloat(e, 64)
			if err != nil {
				return nil, err
			}
			out = append(out, f)
		}
		return out, nil
	case 1009, 1015:
		return arrayItems(s), nil
	}
	return s, nil
}

// arrayItems splits a one-dimensional PostgreSQL array: {1,2} or {"C:\\a b.nef",c}
func arrayItems(s string) []string {
	out := []string{}
	s = strings.TrimSuffix(strings.TrimPrefix(s, "{"), "}")
	if s == "" {
		return out
	}
	var cur strings.Builder
	quoted := false
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case c == '\\' && i+1 < len(s):
			i++
			cur.WriteByte(s[i])
		case c == '"':
			quoted = !quoted
		case c == ',' && !quoted:
			out = append(out, cur.String())
			cur.Reset()
		default:
			cur.WriteByte(c)
		}
	}
	return append(out, cur.String())
}

// ---- values of a row ----

func intOf(r J, k string) int { n, _ := r[k].(int); return n }

func intPtr(r J, k string) *int {
	if n, is := r[k].(int); is {
		return &n
	}
	return nil
}

func strOf(r J, k string) string { s, _ := r[k].(string); return s }

func boolOf(r J, k string) bool { b, _ := r[k].(bool); return b }

func intsOf(r J, k string) []int {
	if v, is := r[k].([]int); is {
		return v
	}
	return []int{}
}

func column(rows []J, k string) []int {
	out := []int{}
	for _, r := range rows {
		out = append(out, intOf(r, k))
	}
	return out
}

// ---- errors ----

func isOffline(err error) bool {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		return pe.Code == "57P03" || pe.Code == "3D000" || pe.Code == "28P01"
	}
	var ce *pgconn.ConnectError
	var oe *net.OpError
	return errors.As(err, &ce) || errors.As(err, &oe)
}

func hasCode(err error, code string) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == code
}

func errText(err error) string {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		return pe.Message
	}
	return err.Error()
}

func hasGuestMatches(ctx context.Context, q querier) (bool, error) {
	r, err := one(ctx, q, "SELECT to_regclass('guest_matches') IS NOT NULL AS ok")
	return boolOf(r, "ok"), err
}
