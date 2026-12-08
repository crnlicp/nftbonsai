import Json "mo:json";
import Text "mo:core/Text";
import Nat "mo:core/Nat";
import Nat32 "mo:core/Nat32";
import Char "mo:core/Char";
import Float "mo:core/Float";
import Int "mo:core/Int";
import Iter "mo:core/Iter";
import Result "mo:core/Result";

module {
  public type Invoice = {
    id : Text;
    intent : Text;
    currency : Text;
    amount : Nat;
    billing : Text;
    status : Text;
    sandbox : ?Bool;
    url : ?Text;
  };
  public func field(value : Json.Json, name : Text) : ?Json.Json {
    switch (value) {
      case (#object_ entries) {
        for ((k, v) in entries.values()) { if (k == name) return ?v };
        null;
      };
      case _ null;
    };
  };
  public func text(value : Json.Json, name : Text) : ?Text {
    switch (field(value, name)) { case (?#string t) ?t; case _ null };
  };
  // Whole cents, rounded: Paw may send 49, 49.0, "49.00" or a float with binary noise.
  public func cents(value : Json.Json, name : Text) : ?Nat {
    switch (field(value, name)) {
      case (?#number(#int n)) { if (n >= 0) ?(Int.abs(n) * 100) else null };
      case (?#number(#float f)) {
        if (f < 0 or f > 1e9) null else ?Int.abs(Float.nearest(f * 100).toInt());
      };
      case (?#string s) {
        let parts = s.trim(#char ' ').split(#char '.').toArray();
        if (parts.size() == 0 or parts.size() > 2 or parts[0].size() == 0) return null;
        let ?whole = Nat.fromText(parts[0]) else return null;
        if (parts.size() == 1) return ?(whole * 100);
        if (parts[1].size() == 0 or not parts[1].chars().all(func c = c >= '0' and c <= '9')) return null;
        let digits = Iter.toArray(parts[1].chars());
        let d = func(i : Nat) : Nat = if (i < digits.size()) Nat32.toNat(Char.toNat32(digits[i]) - 48) else 0;
        ?(whole * 100 + d(0) * 10 + d(1) + (if (d(2) >= 5) 1 else 0));
      };
      case _ null;
    };
  };
  public func decimal(value : Json.Json, name : Text) : ?Nat {
    switch (cents(value, name)) { case (?c) if (c % 100 == 0) ?(c / 100) else null; case null null };
  };
  func raw(value : Json.Json, name : Text) : Text {
    let t = switch (field(value, name)) { case (?v) Json.stringify(v, null); case null "missing" };
    if (t.size() > 40) "too long" else t;
  };
  public func decode(value : Json.Json) : Result.Result<Invoice, Text> {
    let ?id = text(value, "order_id") else return #err("invoice missing order_id");
    if (id.size() != 24 or not id.chars().all(func c = (c >= '0' and c <= '9') or (c >= 'a' and c <= 'f'))) return #err("invalid Paw invoice ID");
    let ?intent = text(value, "extra") else return #err("invoice missing intent");
    let ?currency = text(value, "fiat_currency") else return #err("invoice missing fiat_currency");
    // initial_fiat_amount is the invoice's original price; fall back to fiat_amount only when Paw omits it.
    let amountField = switch (field(value, "initial_fiat_amount")) { case (null or ?#null_) "fiat_amount"; case _ "initial_fiat_amount" };
    let ?amount = decimal(value, amountField) else return #err("invalid " # amountField # ": " # raw(value, amountField));
    let ?billing = text(value, "billing_type") else return #err("invoice missing billing_type");
    let ?status = text(value, "status") else return #err("invoice missing status");
    let sandbox = switch (field(value, "sandbox")) {
      case (?#bool b) ?b;
      case (null or (?#null_)) null;
      case _ return #err("invalid sandbox marker");
    };
    #ok({ id; intent; currency; amount; billing; status; sandbox; url = text(value, "payment_url") });
  };
  public func envelope(body : Text) : Result.Result<Json.Json, Text> {
    let value = switch (Json.parse(body)) { case (#ok v) v; case (#err _) return #err("invalid Paw JSON") };
    switch (field(value, "ok")) {
      case (?#bool true) {
        switch (field(value, "result")) { case (?r) #ok r; case null #err("Paw response missing result") };
      };
      case _ #err("Paw request rejected or invalid envelope");
    };
  };
  public func parse(body : Text) : Result.Result<Invoice, Text> {
    switch (envelope(body)) { case (#err e) #err e; case (#ok v) decode(v) };
  };
  public func createBody(intent : Text, amount : Nat, asset : Text, redirect : Text) : Text {
    Json.stringify(Json.obj([
      ("amount", Json.str(amount.toText() # ".00")),
      ("fiat_currency", Json.str("EUR")),
      ("billing_type", Json.str("STATIC")),
      ("asset", Json.str(asset)),
      ("accepted_coins", Json.arr([Json.str(asset)])),
      ("underpay_tolerance", Json.int(0)),
      ("permanent_address", Json.bool(false)),
      // Seconds; Paw's default is 3600. Ten minutes keeps abandoned checkouts short.
      ("ttl", Json.int(600)),
      ("extra", Json.str(intent)),
      ("title", Json.str("ICPBonsai")),
      ("on_paid_url", if (redirect == "") Json.nullable() else Json.str(redirect # "/mint")),
      ("on_cancel_url", if (redirect == "") Json.nullable() else Json.str(redirect # "/mint")),
    ]), null);
  };
  public func validUrl(url : Text) : Bool {
    // Paw documents https://pawpayments.com/checkout/<uuid>; pay. is kept for older links.
    (url.startsWith(#text "https://pawpayments.com/checkout/") or url.startsWith(#text "https://pay.pawpayments.com/checkout/")) and url.size() <= 500;
  };
  public func environmentMatches(invoice : Invoice, sandbox : Bool) : Bool {
    // Paw documents key-routed environments; only webhooks guarantee this marker.
    invoice.sandbox == null or invoice.sandbox == ?sandbox;
  };
  public func paid(status : Text) : Bool { status == "success" or status == "paid_over" };
  public func terminal(status : Text) : Bool {
    paid(status) or status == "failed" or status == "high_risk" or status == "cancelled" or status == "expired" or status == "refunded";
  };
  public func known(status : Text) : Bool {
    terminal(status) or status == "created" or status == "confirming" or status == "partially_paid";
  };
  public func canonical(invoice : Invoice) : Text {
    Json.stringify(Json.obj([
      ("ok", Json.bool(true)),
      ("result", Json.obj([
        ("order_id", Json.str(invoice.id)), ("extra", Json.str(invoice.intent)),
        ("fiat_currency", Json.str(invoice.currency)), ("initial_fiat_amount", Json.int(invoice.amount)),
        ("billing_type", Json.str(invoice.billing)), ("status", Json.str(invoice.status)),
        ("sandbox", switch (invoice.sandbox) { case (?b) Json.bool(b); case null Json.nullable() }),
      ])),
    ]), null);
  };
}
