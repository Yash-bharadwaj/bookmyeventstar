"use client";

import { useState } from "react";
import {
  ArrowLeft, Calendar, MapPin, User, Phone, Mail,
  IndianRupee, Mic2, CheckCircle, Plane, Wrench, Receipt, UtensilsCrossed,
  Wallet, AlertTriangle, CreditCard,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatDate, formatCurrency, getStatusColor, getStatusLabel, getInitials } from "@/lib/utils";
import { summarizePayments } from "@/lib/payments";
import { db } from "@/lib/firebase/client";
import { doc, updateDoc, addDoc, collection, serverTimestamp } from "firebase/firestore";
import { notifyUser, emailUser } from "@/lib/notifications/client";
import toast from "react-hot-toast";
import { useRouter } from "next/navigation";
import Link from "next/link";

const TASK_LABELS: Record<string, string> = {
  artist_confirmation: "Artist Confirmation",
  travel_stay: "Travel & Stay",
  technical: "Technical Setup",
  payment_docs: "Payments & Docs",
  hospitality: "Hospitality",
};
const TASK_ICONS: Record<string, LucideIcon> = {
  artist_confirmation: Mic2, travel_stay: Plane, technical: Wrench,
  payment_docs: Receipt, hospitality: UtensilsCrossed,
};
const TASK_COLORS: Record<string, string> = {
  artist_confirmation: "bg-gold-100 text-gold-600",
  travel_stay: "bg-navy-100 text-navy-700",
  technical: "bg-amber-100 text-amber-600",
  payment_docs: "bg-emerald-100 text-emerald-600",
  hospitality: "bg-gold-100 text-gold-700",
};

export function CoordinatorBookingDetail({ booking, artistSharePct }: { booking: any; artistSharePct: number }) {
  const router = useRouter();
  const [updatingTask, setUpdatingTask] = useState<string | null>(null);
  const [bookingStatus, setBookingStatus] = useState(booking.status);
  const [savingStatus, setSavingStatus] = useState(false);
  // Cancellation
  const [cancellationReason, setCancellationReason] = useState("");
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  // Artist Settlement — default amount follows the platform's configured
  // artist share (Admin → Settings → Platform), not a hardcoded split.
  const [settlementAmount, setSettlementAmount] = useState(
    String(Math.round(booking.total_amount * (artistSharePct / 100)))
  );
  const [settlementNotes, setSettlementNotes] = useState("");
  const [savingSettlement, setSavingSettlement] = useState(false);
  const [existingSettlement, setExistingSettlement] = useState<{ amount: number; status: string } | null>(
    booking.settlement ?? null
  );
  // Client payments (advance/final) — tracked separately from the artist
  // settlement above; source of truth is the payments subcollection, not
  // the static advance_amount/balance_amount snapshot taken at booking creation.
  const [payments, setPayments] = useState<any[]>(booking.payments ?? []);
  const [showPaymentDialog, setShowPaymentDialog] = useState(false);
  const [paymentType, setPaymentType] = useState<"advance" | "final">("advance");
  const [paymentAmount, setPaymentAmount] = useState("");
  const [paymentNotes, setPaymentNotes] = useState("");
  const [savingPayment, setSavingPayment] = useState(false);

  const paymentSummary = summarizePayments(booking.total_amount, payments);

  const openPaymentDialog = (type: "advance" | "final") => {
    setPaymentType(type);
    setPaymentAmount(String(type === "advance" ? booking.advance_amount : paymentSummary.pendingBalance));
    setPaymentNotes("");
    setShowPaymentDialog(true);
  };

  const recordPayment = async () => {
    const amount = Number(paymentAmount);
    if (!amount || amount <= 0) { toast.error("Enter a valid amount"); return; }
    setSavingPayment(true);
    try {
      const docRef = await addDoc(collection(db, "bookings", booking.id, "payments"), {
        type: paymentType,
        amount,
        status: "paid",
        notes: paymentNotes.trim() || null,
        paid_at: serverTimestamp(),
        created_at: serverTimestamp(),
      });
      const newPayment = { id: docRef.id, type: paymentType, amount, status: "paid", notes: paymentNotes.trim() || null };
      const updated = [...payments, newPayment];
      setPayments(updated);

      const pendingAfter = summarizePayments(booking.total_amount, updated).pendingBalance;
      const clientId = booking.enquiry?.client?.id;
      if (clientId) {
        const label = paymentType === "advance" ? "advance" : "balance";
        const payload = {
          title: "Payment recorded",
          message: `We've recorded your ${formatCurrency(amount)} ${label} payment for ${booking.enquiry?.event_type ?? "your event"}. Balance remaining: ${formatCurrency(pendingAfter)}.`,
          type: "success" as const,
          link: "/client/payments",
        };
        await notifyUser(clientId, payload);
        emailUser(clientId, payload).catch(() => {});
      }

      toast.success("Payment recorded!");
      setShowPaymentDialog(false);
      router.refresh();
    } catch {
      toast.error("Couldn't record the payment — please try again");
    }
    setSavingPayment(false);
  };

  const updateTask = async (taskId: string, done: boolean) => {
    setUpdatingTask(taskId);
    await updateDoc(doc(db, "bookings", booking.id, "tasks", taskId), {
      status: done ? "done" : "pending",
      updated_at: serverTimestamp(),
    });
    toast.success(done ? "Task complete!" : "Task reopened");
    setUpdatingTask(null);
    router.refresh();
  };

  const updateStatus = async (overrideStatus?: string, reason?: string) => {
    const finalStatus = overrideStatus ?? bookingStatus;
    setSavingStatus(true);
    const updatePayload: Record<string, unknown> = { status: finalStatus, updated_at: serverTimestamp() };
    if (finalStatus === "cancelled" && reason) updatePayload.cancellation_reason = reason;
    await updateDoc(doc(db, "bookings", booking.id), updatePayload);
    if (finalStatus === "completed") {
      await updateDoc(doc(db, "enquiries", booking.enquiry_id), { status: "completed", updated_at: serverTimestamp() });
    }

    // Both sides of the booking need to know it was cancelled or completed —
    // neither the client nor the artist otherwise has a way to find out.
    if (finalStatus === "cancelled" || finalStatus === "completed") {
      const eventType = booking.enquiry?.event_type ?? "your event";
      const clientId = booking.enquiry?.client?.id;
      const artistId = booking.artist?.user_id;
      const notifications: Promise<void>[] = [];
      if (finalStatus === "cancelled") {
        const suffix = reason ? `: "${reason}"` : ".";
        if (clientId) {
          notifications.push(notifyUser(clientId, {
            title: "Booking Cancelled",
            message: `Your booking for ${eventType} has been cancelled${suffix}`,
            type: "warning",
            link: "/client/events",
          }));
        }
        if (artistId) {
          notifications.push(notifyUser(artistId, {
            title: "Booking Cancelled",
            message: `Your booking for ${eventType} has been cancelled${suffix}`,
            type: "warning",
            link: "/artist/bookings",
          }));
        }
      } else {
        if (clientId) {
          notifications.push(notifyUser(clientId, {
            title: "Event Completed",
            message: `Your ${eventType} is marked complete. We'd love your feedback!`,
            type: "success",
            link: "/client/events",
          }));
        }
        if (artistId) {
          notifications.push(notifyUser(artistId, {
            title: "Event Completed",
            message: `${eventType} is marked complete. Settlement will follow.`,
            type: "success",
            link: "/artist/earnings",
          }));
        }
      }
      await Promise.all(notifications).catch(() => {});
    }

    toast.success("Booking status updated!");
    setSavingStatus(false);
    setShowCancelDialog(false);
    router.refresh();
  };

  const handleStatusChange = (newStatus: string) => {
    setBookingStatus(newStatus);
    if (newStatus === "cancelled") setShowCancelDialog(true);
  };

  const recordSettlement = async () => {
    if (!settlementAmount || Number(settlementAmount) <= 0) {
      toast.error("Enter a valid settlement amount");
      return;
    }
    setSavingSettlement(true);
    try {
      await addDoc(collection(db, "bookings", booking.id, "payments"), {
        type: "artist_settlement",
        amount: Number(settlementAmount),
        status: "paid",
        notes: settlementNotes || `Settlement for booking ${booking.id.slice(0, 8).toUpperCase()}`,
        paid_at: serverTimestamp(),
        created_at: serverTimestamp(),
      });
      if (booking.artist?.user_id) {
        await notifyUser(booking.artist.user_id, {
          title: "Payment Settled",
          message: `Your settlement of ${new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 0 }).format(Number(settlementAmount))} has been processed.`,
          type: "success",
          link: "/artist/earnings",
        });
      }
      setExistingSettlement({ amount: Number(settlementAmount), status: "paid" });
      toast.success("Artist settlement recorded!");
      router.refresh();
    } catch {
      toast.error("Couldn't record the settlement — please try again");
    }
    setSavingSettlement(false);
  };

  const completedTasks = (booking.tasks ?? []).filter((t: any) => t.status === "done").length;
  const totalTasks = (booking.tasks ?? []).length;

  return (
    <div className="p-4 md:p-6 max-w-4xl mx-auto space-y-6">
      <Link href="/coordinator/bookings">
        <Button variant="ghost" size="sm" className="gap-2 -ml-2">
          <ArrowLeft className="w-4 h-4" />Back to Bookings
        </Button>
      </Link>

      {/* Header */}
      <div className="flex items-start justify-between flex-wrap gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold">{booking.enquiry?.event_type ?? "Booking"}</h1>
          <p className="text-muted-foreground text-sm mt-1">Booking #{booking.id.slice(0, 8).toUpperCase()}</p>
        </div>
        <span className={`px-3 py-1.5 rounded-full text-sm font-semibold ${getStatusColor(booking.status)}`}>
          {getStatusLabel(booking.status)}
        </span>
      </div>

      {/* Event Details */}
      <div className="rounded-2xl border p-5">
        <h2 className="font-semibold text-sm mb-4 flex items-center gap-2">
          <Calendar className="w-4 h-4 text-blue-500" />Event Details
        </h2>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
          <div>
            <p className="text-muted-foreground text-xs">Date</p>
            <p className="font-medium mt-0.5">{formatDate(booking.event_date)}</p>
          </div>
          <div>
            <p className="text-muted-foreground text-xs">Venue</p>
            <p className="font-medium mt-0.5">{booking.venue}</p>
          </div>
          <div>
            <p className="text-muted-foreground text-xs">City</p>
            <p className="font-medium mt-0.5">{booking.city}</p>
          </div>
          <div>
            <p className="text-muted-foreground text-xs">Pending Balance</p>
            <p className="font-medium mt-0.5">{formatCurrency(paymentSummary.pendingBalance)}</p>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-3 gap-3">
          <div className="p-3 rounded-xl bg-blue-50 text-center">
            <p className="text-xs text-blue-600">Total</p>
            <p className="font-bold text-blue-700">{formatCurrency(booking.total_amount)}</p>
          </div>
          <div className="p-3 rounded-xl bg-green-50 text-center">
            <p className="text-xs text-green-600">Paid So Far</p>
            <p className="font-bold text-green-700">{formatCurrency(paymentSummary.paidTotal)}</p>
          </div>
          <div className="p-3 rounded-xl bg-amber-50 text-center">
            <p className="text-xs text-amber-600">Pending Balance</p>
            <p className="font-bold text-amber-700">{formatCurrency(paymentSummary.pendingBalance)}</p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* Client */}
        <div className="rounded-2xl border p-5 space-y-3">
          <h2 className="font-semibold text-sm flex items-center gap-2">
            <User className="w-4 h-4 text-navy-600" />Client
          </h2>
          {booking.enquiry?.client ? (
            <div className="space-y-2 text-sm">
              <p className="font-medium">{booking.enquiry.client.name}</p>
              <a href={`tel:${booking.enquiry.client.phone}`} className="flex items-center gap-2 text-muted-foreground">
                <Phone className="w-3.5 h-3.5" />{booking.enquiry.client.phone}
              </a>
              <a href={`mailto:${booking.enquiry.client.email}`} className="flex items-center gap-2 text-muted-foreground">
                <Mail className="w-3.5 h-3.5" />{booking.enquiry.client.email}
              </a>
            </div>
          ) : <p className="text-sm text-muted-foreground">No client info</p>}
        </div>

        {/* Artist */}
        <div className="rounded-2xl border p-5 space-y-3">
          <h2 className="font-semibold text-sm flex items-center gap-2">
            <Mic2 className="w-4 h-4 text-gold-600" />Artist
          </h2>
          {booking.artist ? (
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-gold-100 flex items-center justify-center text-gold-700 font-bold text-sm">
                  {getInitials(booking.artist.user?.name ?? "A")}
                </div>
                <div>
                  <p className="font-medium">{booking.artist.user?.name}</p>
                  <div className="flex gap-1 mt-0.5">
                    {(booking.artist.categories ?? []).slice(0, 2).map((c: string) => (
                      <Badge key={c} variant="secondary" className="text-[10px]">{c}</Badge>
                    ))}
                  </div>
                </div>
              </div>
              <a href={`tel:${booking.artist.user?.phone}`} className="flex items-center gap-2 text-muted-foreground">
                <Phone className="w-3.5 h-3.5" />{booking.artist.user?.phone}
              </a>
            </div>
          ) : <p className="text-sm text-muted-foreground">No artist assigned</p>}
        </div>
      </div>

      {/* Status Update */}
      <div className="rounded-2xl border p-5 space-y-3">
        <h2 className="font-semibold text-sm">Update Booking Status</h2>
        <div className="flex items-center gap-3">
          <Select value={bookingStatus} onValueChange={handleStatusChange}>
            <SelectTrigger className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="pending">Pending (Awaiting Artist)</SelectItem>
              <SelectItem value="confirmed">Confirmed</SelectItem>
              <SelectItem value="in_progress">In Progress</SelectItem>
              <SelectItem value="completed">Completed</SelectItem>
              <SelectItem value="cancelled">Cancelled</SelectItem>
            </SelectContent>
          </Select>
          <Button
            onClick={() => updateStatus()}
            loading={savingStatus}
            disabled={bookingStatus === booking.status || bookingStatus === "cancelled"}
          >
            Update
          </Button>
        </div>
        {booking.cancellation_reason && (
          <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
            <span className="font-semibold">Cancellation reason:</span> {booking.cancellation_reason}
          </p>
        )}
      </div>

      {/* Client Payments */}
      <div className="rounded-2xl border p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold text-sm flex items-center gap-2">
            <CreditCard className="w-4 h-4 text-blue-500" />Client Payments
          </h2>
          <Button size="sm" onClick={() => openPaymentDialog(paymentSummary.advancePaid ? "final" : "advance")}>
            <CreditCard className="w-3.5 h-3.5 mr-1.5" />Record Payment
          </Button>
        </div>

        {payments.length === 0 ? (
          <p className="text-sm text-muted-foreground">No client payments recorded yet.</p>
        ) : (
          <div className="space-y-1.5">
            {payments.map((p: any) => (
              <div key={p.id} className="flex items-center justify-between text-sm p-2.5 rounded-lg bg-muted/30">
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${p.status === "paid" ? "bg-emerald-500" : "bg-amber-500"}`} />
                  <span className="capitalize">{p.type} payment</span>
                  {p.notes && <span className="text-xs text-muted-foreground">· {p.notes}</span>}
                </div>
                <div className="text-right">
                  <p className="font-medium">{formatCurrency(p.amount)}</p>
                  {p.paid_at && <p className="text-xs text-muted-foreground">{formatDate(p.paid_at)}</p>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Artist Settlement — always shown so coordinator can record at any stage */}
      {(
        <div className="rounded-2xl border p-5 space-y-4">
          <h2 className="font-semibold text-sm flex items-center gap-2">
            <Wallet className="w-4 h-4 text-emerald-500" />Artist Settlement
          </h2>
          {existingSettlement ? (
            <div className="flex items-center gap-3 p-3 rounded-xl bg-emerald-50 border border-emerald-200">
              <CheckCircle className="w-5 h-5 text-emerald-600 flex-shrink-0" />
              <div>
                <p className="text-sm font-semibold text-emerald-800">Settlement Paid</p>
                <p className="text-xs text-emerald-600">{formatCurrency(existingSettlement.amount)} settled to artist</p>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                <div className="p-2.5 rounded-xl bg-blue-50 border border-blue-100">
                  <p className="text-blue-500 font-medium">Total</p>
                  <p className="font-bold text-blue-700 mt-0.5">{formatCurrency(booking.total_amount)}</p>
                </div>
                <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-100">
                  <p className="text-amber-500 font-medium">Platform Fee (~{100 - artistSharePct}%)</p>
                  <p className="font-bold text-amber-700 mt-0.5">{formatCurrency(Math.round(booking.total_amount * ((100 - artistSharePct) / 100)))}</p>
                </div>
                <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-100">
                  <p className="text-emerald-500 font-medium">Artist Share (~{artistSharePct}%)</p>
                  <p className="font-bold text-emerald-700 mt-0.5">{formatCurrency(Math.round(booking.total_amount * (artistSharePct / 100)))}</p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-xs">Settlement Amount (₹)</Label>
                  <div className="relative">
                    <IndianRupee className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                    <Input
                      type="number"
                      className="pl-8"
                      value={settlementAmount}
                      onChange={(e) => setSettlementAmount(e.target.value)}
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Notes (optional)</Label>
                  <Input
                    placeholder="e.g. via NEFT, ref #12345"
                    value={settlementNotes}
                    onChange={(e) => setSettlementNotes(e.target.value)}
                  />
                </div>
              </div>
              <Button
                onClick={recordSettlement}
                loading={savingSettlement}
                variant="success"
                className="w-full"
              >
                <Wallet className="w-4 h-4 mr-2" />Record Artist Settlement
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Record Payment Dialog */}
      <Dialog open={showPaymentDialog} onOpenChange={setShowPaymentDialog}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Record Payment</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div className="space-y-1.5">
              <Label className="text-xs">Payment Type</Label>
              <Select value={paymentType} onValueChange={(v) => setPaymentType(v as "advance" | "final")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="advance">Advance</SelectItem>
                  <SelectItem value="final">Final Balance</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Amount (₹)</Label>
              <div className="relative">
                <IndianRupee className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                <Input
                  type="number"
                  className="pl-8 font-semibold text-lg"
                  value={paymentAmount}
                  onChange={(e) => setPaymentAmount(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">Notes (optional)</Label>
              <Input
                placeholder="e.g. Cash received, UPI ref #12345"
                value={paymentNotes}
                onChange={(e) => setPaymentNotes(e.target.value)}
              />
            </div>
            <div className="flex flex-col-reverse sm:flex-row gap-3 sm:justify-end">
              <Button variant="outline" className="w-full sm:w-auto" onClick={() => setShowPaymentDialog(false)}>Cancel</Button>
              <Button className="w-full sm:w-auto" onClick={recordPayment} loading={savingPayment}>
                <CreditCard className="w-4 h-4 mr-2" />Confirm Payment
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Cancellation Dialog */}
      <Dialog open={showCancelDialog} onOpenChange={(o) => { if (!o) { setShowCancelDialog(false); setBookingStatus(booking.status); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-600">
              <AlertTriangle className="w-5 h-5" />Cancel Booking
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <p className="text-sm text-muted-foreground">
              This will cancel the booking for <span className="font-semibold text-foreground">{booking.enquiry?.event_type}</span>. Please provide a reason.
            </p>
            <div className="space-y-1.5">
              <Label>Cancellation Reason <span className="text-destructive">*</span></Label>
              <Textarea
                placeholder="e.g. Client requested cancellation, Artist unavailable, Budget constraints…"
                value={cancellationReason}
                onChange={(e) => setCancellationReason(e.target.value)}
                className="min-h-[80px]"
              />
            </div>
            <div className="flex gap-3 justify-end">
              <Button variant="outline" onClick={() => { setShowCancelDialog(false); setBookingStatus(booking.status); }}>
                Go Back
              </Button>
              <Button
                variant="destructive"
                loading={savingStatus}
                disabled={!cancellationReason.trim()}
                onClick={() => updateStatus("cancelled", cancellationReason)}
              >
                Confirm Cancellation
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Tasks Checklist */}
      <div className="rounded-2xl border p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold text-sm">Checklist Progress</h2>
          <span className="text-xs text-muted-foreground">{completedTasks}/{totalTasks} done</span>
        </div>
        {totalTasks > 0 && (
          <div className="w-full h-2 bg-muted rounded-full overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-navy-500 to-navy-700 rounded-full transition-all"
              style={{ width: `${(completedTasks / totalTasks) * 100}%` }}
            />
          </div>
        )}
        {(booking.tasks ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No tasks created for this booking.</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {(booking.tasks ?? []).map((task: any) => {
              const Icon = TASK_ICONS[task.type] ?? Wrench;
              return (
                <div key={task.id} className="flex items-center gap-2.5 p-3 rounded-xl border hover:bg-accent/30 transition-colors">
                  <div className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${TASK_COLORS[task.type] ?? "bg-gray-100 text-gray-600"}`}>
                    <Icon className="w-4 h-4" />
                  </div>
                  <span className="flex-1 text-sm font-medium">{TASK_LABELS[task.type] ?? task.type}</span>
                  <Switch
                    checked={task.status === "done"}
                    disabled={updatingTask === task.id}
                    onCheckedChange={(checked) => updateTask(task.id, checked)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
