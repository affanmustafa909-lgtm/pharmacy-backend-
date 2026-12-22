import type { ChargeRule, Prisma } from "@prisma/client";
import {
  calculateCharges,
  DeliveryRuleConfigurationError,
  type ChargeRuleInput,
} from "../domain/charges.js";
import { getStoreOrderEligibility } from "../domain/storeAvailability.js";
import {
  DEFAULT_MAX_DELIVERY_DISTANCE_KM,
  validateDeliveryCity,
} from "../domain/deliveryArea.js";
import { isExpired } from "../lib/expiry.js";
import { HttpError } from "../lib/http.js";
import { isWithinPakistan } from "../lib/pakistanBoundary.js";
import {
  isEligiblePakistanAddress,
  isPakistanCountry,
  normalizePakistanPhone,
  normalizePakistanRegion,
} from "../lib/pakistanAddress.js";
import { prisma } from "../lib/prisma.js";
import { notifyCustomer, notifyRiderInbox } from "./notifications.js";
import { getDeliveryDistanceKm } from "./distance.js";
import { getDeliveryEtaMinutes } from "../domain/deliveryEta.js";
import { formatAddressLine as formatCustomerLine } from "./deliveryAddress.js";
import { geocodeStructuredAddress } from "./geocode.js";
import { codPayload, isCodPaymentLabel } from "./cod.js";
import { dec, money } from "./money.js";
import {
  attachPaymentToCheckout,
  claimPaymentForCheckout,
  releasePaymentClaim,
} from "./payments.js";
import { findAssignedRiderForStore } from "./riders.js";
import { getDeliveryOtpPublicStatus } from "./deliveryOtp.js";
import { formatAppMoney, getActiveCurrencyConfig } from "./currency.js";
import { destinationCoordsFromAddressJson } from "./pickupVerify.js";

export type DeliveryType = "standard" | "express" | "pickup";

const ORDER_NUMBER_BASE = 10480;

/** Allocate the next RX-* number from the highest existing value (never reuse after deletes). */
export async function allocateNextOrderNumber(
  tx: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ max: number | null }>>`
    SELECT MAX(CAST(SUBSTRING(number FROM 4) AS INTEGER)) AS max
    FROM "Order"
    WHERE number ~ '^RX-[0-9]+$'
  `;
  const max = rows[0]?.max;
  const next =
    Math.max(
      ORDER_NUMBER_BASE,
      typeof max === "number" ? max : ORDER_NUMBER_BASE,
    ) + 1;
  return `RX-${next}`;
}

export function toRule(rule: ChargeRule): ChargeRuleInput {
  return {
    kind: rule.kind,
    label: rule.label,
    mode: rule.mode,
    amount: money(rule.amount),
    percentBase: rule.percentBase,
    deliveryType: rule.deliveryType,
    minDistanceKm: rule.minDistanceKm,
    maxDistanceKm: rule.maxDistanceKm,
    perKmRate: rule.perKmRate != null ? money(rule.perKmRate) : null,
    active: rule.active,
  };
}

type VerifiedItem = {
  name?: string;
  strength?: string;
  quantity?: string;
  sku?: string;
};

function matchesVerified(
  productName: string,
  sku: string,
  items: VerifiedItem[],
) {
  const name = productName.toLowerCase();
  return items.some((item) => {
    if (item.sku && item.sku.toLowerCase() === sku.toLowerCase()) return true;
    const itemName = String(item.name ?? "").toLowerCase();
    return itemName && (name.includes(itemName) || itemName.includes(name));
  });
}

export async function quoteOrder(input: {
  storeId: string;
  addressId?: string;
  deliveryType: DeliveryType;
  items: { productId: string; quantity: number }[];
  promoCode?: string;
  prescriptionNumber?: string;
  customerId?: string;
  enforceRx?: boolean;
}) {
  if (!input.items?.length)
    throw new HttpError(400, "Cart is empty", "EMPTY_CART");
  const store = await prisma.store.findUnique({
    where: { id: input.storeId },
    include: { deliveryOptions: true },
  });
  if (!store) throw new HttpError(404, "Store not found");
  // Preserve legacy stores without configured delivery options.
  if (store.deliveryOptions.length > 0) {
    const selectedOption = store.deliveryOptions.find(
      (option) => option.type === input.deliveryType,
    );

    if (!selectedOption || !selectedOption.available) {
      throw new HttpError(
        400,
        `${input.deliveryType} delivery is currently unavailable at this pharmacy`,
        "DELIVERY_OPTION_UNAVAILABLE",
      );
    }
  }
  const storeEligibility = getStoreOrderEligibility(store);
  if (!storeEligibility.eligible) {
    throw new HttpError(
      400,
      storeEligibility.reason ??
        "This store is not accepting app orders right now",
      "STORE_NOT_ACCEPTING_ORDERS",
    );
  }

  let deliveryDistanceKm: number | null = null;
  let resolvedAddressLine = "";

  if (input.deliveryType !== "pickup") {
    if (!input.customerId || !input.addressId) {
      throw new HttpError(400, "Select a saved delivery address");
    }

    const address = await prisma.customerAddress.findFirst({
      where: { id: input.addressId, customerId: input.customerId },
    });

    if (!address) {
      throw new HttpError(400, "Selected delivery address was not found");
    }

    if (!isPakistanCountry(address.country ?? "")) {
      throw new HttpError(400, "Delivery addresses must be within Pakistan");
    }

    if (!normalizePakistanRegion(address.state ?? "")) {
      throw new HttpError(400, "Select a valid Pakistani province or region");
    }

    if (!address.phone || !normalizePakistanPhone(address.phone)) {
      throw new HttpError(400, "Enter a valid Pakistani mobile number");
    }

    // Show only what the customer entered Ã¢â‚¬â€ do not append geocoded state/country
    // (Nominatim often returns local-script names the user never typed).
    resolvedAddressLine =
      formatCustomerLine({
        houseNo: address.houseNo,
        street: address.street,
        area: address.subCity,
        city: address.city,
        landmark: address.landmark,
        line: address.line,
      }) || address.line;

    let toLat = address.latitude;
    let toLng = address.longitude;

    if (toLat == null || toLng == null) {
      const geocoded = await geocodeStructuredAddress({
        street: address.street,
        subCity: address.subCity,
        city: address.city,
        state: address.state,
        postalCode: address.postalCode,
        country: address.country,
        line: address.line,
      });
      if (geocoded) {
        if (
          geocoded.country?.trim().toLowerCase() !== "pakistan" ||
          !isEligiblePakistanAddress({
            country: "Pakistan",
            state: address.state,
            phone: address.phone,
            latitude: geocoded.latitude,
            longitude: geocoded.longitude,
          })
        ) {
          throw new HttpError(
            400,
            "The delivery location could not be verified within Pakistan",
          );
        }

        toLat = geocoded.latitude;
        toLng = geocoded.longitude;
        await prisma.customerAddress.update({
          where: { id: address.id },
          data: { latitude: toLat, longitude: toLng },
        });
      }
    }

    if (
      toLat == null ||
      toLng == null ||
      store.mapLat == null ||
      store.mapLng == null
    ) {
      throw new HttpError(
        400,
        "GPS coordinates are missing. Update your delivery place using Search or Current Location.",
      );
    }

    if (
      !isEligiblePakistanAddress({
        country: address.country,
        state: address.state,
        phone: address.phone,
        latitude: toLat,
        longitude: toLng,
      }) ||
      !isWithinPakistan(store.mapLat, store.mapLng)
    ) {
      throw new HttpError(
        400,
        "Delivery and store locations must be within Pakistan",
      );
    }

    deliveryDistanceKm = await getDeliveryDistanceKm({
      fromLat: store.mapLat,
      fromLng: store.mapLng,
      toLat,
      toLng,
    });

    const configuredMaxKm =
      store.maxDeliveryDistanceKm != null && store.maxDeliveryDistanceKm > 0
        ? store.maxDeliveryDistanceKm
        : DEFAULT_MAX_DELIVERY_DISTANCE_KM;

    const maxDeliveryKm = Math.min(
      configuredMaxKm,
      DEFAULT_MAX_DELIVERY_DISTANCE_KM,
    );

    if (deliveryDistanceKm > maxDeliveryKm) {
      throw new HttpError(
        400,
        `Delivery is unavailable beyond ${maxDeliveryKm} km from this pharmacy.`,
      );
    }

    const areaCheck = validateDeliveryCity({
      storeName: store.name,
      storeCity: store.city,
      storeAddress: store.address,
      storeCountry: store.country,
      deliveryCities: store.deliveryCities,
      maxDeliveryDistanceKm: store.maxDeliveryDistanceKm,
      customerCity: address.city,
      customerCountry: address.country,
      customerLine: address.line,
      distanceKm: deliveryDistanceKm,
    });

    // Always honor Admin deliveryCities / radius for customer checkout.
    if (!areaCheck.allowed) {
      throw new HttpError(
        400,
        areaCheck.reason ||
          "Sorry, delivery is not available for this address.",
        "OUT_OF_CITY",
      );
    }
  }
  const products = await prisma.product.findMany({
    where: { id: { in: input.items.map((item) => item.productId) } },
  });
  const byId = new Map(products.map((product) => [product.id, product]));
  let productSubtotal = 0;
  const lines = input.items.map((item) => {
    const product = byId.get(item.productId);
    if (!product)
      throw new HttpError(
        400,
        "A product in the cart was removed and cannot be ordered",
      );
    if (product.held || !product.onlineSale || !product.published) {
      throw new HttpError(400, `${product.name} is unavailable`);
    }
    if (product.storeId !== input.storeId)
      throw new HttpError(
        400,
        "All products in one order must come from the same store",
      );
    if (!Number.isInteger(item.quantity) || item.quantity < 1)
      throw new HttpError(400, "Quantity must be at least 1");
    if (isExpired(product.expiry))
      throw new HttpError(
        400,
        `${product.name} has expired and cannot be sold`,
        "EXPIRED",
      );
    if (product.stock <= 0) {
      throw new HttpError(
        400,
        `${product.name} is out of stock`,
        "OUT_OF_STOCK",
      );
    }
    if (product.stock < item.quantity) {
      throw new HttpError(
        400,
        `${product.name} does not have enough stock`,
        "OUT_OF_STOCK",
      );
    }
    const unitPrice = money(product.price);
    const lineTotal = Math.round(unitPrice * item.quantity * 100) / 100;
    productSubtotal += lineTotal;
    return { product, quantity: item.quantity, unitPrice, lineTotal };
  });

  const rxLines = lines.filter((line) => line.product.rxRequired);
  if (input.enforceRx && rxLines.length) {
    if (!input.customerId)
      throw new HttpError(401, "Sign in to order prescription medicines");
    const prescription = input.prescriptionNumber
      ? await prisma.prescription.findFirst({
          where: {
            number: input.prescriptionNumber,
            customerId: input.customerId,
            storeId: input.storeId,
            status: "approved",
          },
        })
      : await prisma.prescription.findFirst({
          where: {
            customerId: input.customerId,
            storeId: input.storeId,
            status: "approved",
          },
          orderBy: { updatedAt: "desc" },
        });
    if (!prescription) {
      throw new HttpError(
        400,
        "A pharmacist-verified prescription is required before checkout",
        "RX_REQUIRED",
      );
    }
    const verified = Array.isArray(prescription.verifiedItems)
      ? (prescription.verifiedItems as VerifiedItem[])
      : [];
    const fallbackName = prescription.medicineName;
    for (const line of rxLines) {
      const ok =
        matchesVerified(line.product.name, line.product.sku, verified) ||
        (fallbackName &&
          line.product.name.toLowerCase().includes(fallbackName.toLowerCase()));
      if (!ok) {
        throw new HttpError(
          400,
          `${line.product.name} needs pharmacist verification before checkout`,
          "RX_REQUIRED",
        );
      }
    }
  }

  const rules = await prisma.chargeRule.findMany({
    where: { storeId: input.storeId, active: true },
  });
  let charges: ReturnType<typeof calculateCharges>;
  try {
    charges = calculateCharges(
      productSubtotal,
      input.deliveryType,
      rules.map(toRule),
      deliveryDistanceKm,
    );
  } catch (error) {
    if (error instanceof DeliveryRuleConfigurationError) {
      throw new HttpError(400, error.message, "DELIVERY_RULE_NOT_CONFIGURED");
    }
    throw error;
  }
  let discount = 0;
  let promoLabel = "";
  if (input.promoCode?.trim()) {
    const promo = await prisma.promoCode.findFirst({
      where: { code: input.promoCode.trim().toUpperCase(), active: true },
    });
    if (!promo) throw new HttpError(400, "Promo code is not valid");
    discount = money(promo.discount);
    promoLabel = promo.code;
  }
  const total = Math.max(0, Math.round((charges.total - discount) * 100) / 100);
  return {
    lines,
    store,
    deliveryDistanceKm,
    resolvedAddressLine,
    charges: { ...charges, discount, total, promoCode: promoLabel || null },
  };
}

export async function placeOrder(input: {
  customerId: string;
  customerEmail?: string;
  storeId: string;
  addressId?: string;
  deliveryType: DeliveryType;
  paymentLabel: string;
  paymentStatus?: "paid" | "unpaid";
  paymentTransactionId?: string;
  addressLine: string;
  recipientName?: string;
  recipientPhone?: string;
  addressJson?: Prisma.InputJsonValue;
  checkoutGroupId?: string;
  items: { productId: string; quantity: number }[];
  promoCode?: string;
  prescriptionNumber?: string;
  channel?: string;
}) {
  if (input.deliveryType !== "pickup" && !input.addressLine.trim()) {
    throw new HttpError(400, "Add a delivery address");
  }
  let customer = await prisma.user.findUnique({
    where: { id: input.customerId },
  });
  if ((!customer || customer.role !== "CUSTOMER") && input.customerEmail) {
    customer = await prisma.user.findFirst({
      where: { email: input.customerEmail.toLowerCase(), role: "CUSTOMER" },
    });
  }
  if (!customer || customer.role !== "CUSTOMER") {
    throw new HttpError(401, "Sign in again to place this order");
  }
  input.customerId = customer.id;
  const quoted = await quoteOrder({ ...input, enforceRx: true });
  const isCardLabel = /debit card|credit card/i.test(input.paymentLabel);
  if (isCardLabel && !input.paymentTransactionId) {
    throw new HttpError(
      400,
      "Complete card payment before placing this order",
      "PAYMENT_REQUIRED",
    );
  }
  const paymentStatus = input.paymentStatus === "unpaid" ? "unpaid" : "paid";

  // Assign an active rider when available; otherwise leave waiting for assignment.
  let assignedRider: Awaited<ReturnType<typeof findAssignedRiderForStore>> =
    null;
  if (input.deliveryType !== "pickup") {
    assignedRider = await findAssignedRiderForStore(input.storeId);
  }

  const order = await prisma.$transaction(
    async (tx) => {
      for (const line of quoted.lines) {
        const updated = await tx.product.updateMany({
          where: { id: line.product.id, stock: { gte: line.quantity } },
          data: { stock: { decrement: line.quantity } },
        });
        if (updated.count !== 1)
          throw new HttpError(409, `${line.product.name} just sold out`);
      }
      // Never reuse RX numbers after deletes â€” recycled numbers collide with rider inbox history.
      const number = await allocateNextOrderNumber(tx);
      for (const line of quoted.lines) {
        const existingMove = await tx.stockMovement.findFirst({
          where: {
            orderNumber: number,
            productId: line.product.id,
            reason: "order_fulfillment",
          },
        });
        if (existingMove) continue;
        // Leave userId null for customer checkout - stock log is system/order driven, not a desk staff edit.
        await tx.stockMovement.create({
          data: {
            productId: line.product.id,
            storeId: input.storeId,
            quantity: -line.quantity,
            reason: "order_fulfillment",
            orderNumber: number,
            note: "Order placement",
            userId: null,
          },
        });
        const batches = await tx.inventoryBatch.findMany({
          where: { productId: line.product.id },
          orderBy: { expiry: "asc" },
        });
        let remaining = line.quantity;
        for (const batch of batches) {
          if (remaining <= 0) break;
          if (isExpired(batch.expiry) || batch.quantity <= 0) continue;
          const take = Math.min(batch.quantity, remaining);
          await tx.inventoryBatch.update({
            where: { id: batch.id },
            data: { quantity: { decrement: take } },
          });
          remaining -= take;
        }
      }
      const isCod = isCodPaymentLabel(input.paymentLabel);
      const orderTotal = dec(quoted.charges.total);
      const created = await tx.order.create({
        data: {
          number,
          customerId: input.customerId,
          storeId: input.storeId,
          checkoutGroupId: input.checkoutGroupId,
          paymentTransactionId: input.paymentTransactionId,
          riderId: assignedRider?.id ?? null,
          status: "placed",
          paymentStatus: isCod ? "unpaid" : paymentStatus,
          channel: input.channel || "Mobile app",
          deliveryType: input.deliveryType,
          paymentLabel: input.paymentLabel,
          addressLine:
            input.deliveryType === "pickup"
              ? quoted.store.address
              : quoted.resolvedAddressLine || input.addressLine,
          recipientName: String(input.recipientName ?? "").trim(),
          recipientPhone: String(input.recipientPhone ?? "").trim(),
          addressJson: input.addressJson,
          deliveryDistanceKm: quoted.deliveryDistanceKm,
          prescriptionNumber: input.prescriptionNumber ?? "",
          codExpectedAmount: isCod ? orderTotal : null,
          productSubtotal: dec(quoted.charges.productSubtotal),
          deliveryCharge: dec(quoted.charges.deliveryCharge),
          serviceCharge: dec(quoted.charges.serviceCharge),
          bfpCharge: dec(quoted.charges.bfpCharge),
          discount: dec(quoted.charges.discount),
          total: orderTotal,
          items: {
            create: quoted.lines.map((line) => ({
              productId: line.product.id,
              name: line.product.name,
              sku: line.product.sku,
              unitPrice: dec(line.unitPrice),
              quantity: line.quantity,
              lineTotal: dec(line.lineTotal),
            })),
          },
          charges: {
            create: quoted.charges.lines.map((line) => ({
              kind: line.kind,
              label: line.label,
              mode: line.mode,
              rate: dec(line.rate),
              percentBase: line.percentBase,
              baseAmount: dec(line.baseAmount),
              amount: dec(line.amount),
            })),
          },
          activities: {
            create: [
              {
                label: "Order placed",
                detail: input.deliveryType,
                actor: "Customer",
              },
              ...(assignedRider
                ? [
                    {
                      label: "Rider assigned",
                      detail: assignedRider.name,
                      actor: "System",
                    },
                  ]
                : input.deliveryType !== "pickup"
                  ? [
                      {
                        label: "Waiting for rider assignment",
                        detail: "A rider will be assigned soon",
                        actor: "System",
                      },
                    ]
                  : []),
            ],
          },
        },
        include: {
          items: true,
          charges: true,
          store: true,
          rider: true,
          activities: true,
          customer: true,
        },
      });

      const itemSummary = created.items
        .map((item) => `${item.name}Ã—${item.quantity}`)
        .join(", ");
      const customerLabel = created.customer?.name || "Customer";
      await tx.notice.create({
        data: {
          title: "Customer App order received",
          body: `${created.number} from ${customerLabel} at ${created.store.name}: ${itemSummary}. ${input.deliveryType === "pickup" ? "Pickup" : "Delivery"} Â· ${input.paymentLabel}.`,
          at: "Just now",
          page: "orders",
          storeId: created.storeId,
          kind: "customer_app_order",
        },
      });

      return created;
    },
    { maxWait: 10000, timeout: 30000 },
  );
  await notifyCustomer({
    customerId: input.customerId,
    type: "order",
    title: "Order placed",
    body: `${order.number} is confirmed at ${order.store.name}.`,
    data: { orderNumber: order.number, status: order.status },
  });

  if (order.paymentStatus === "paid") {
    await notifyCustomer({
      customerId: input.customerId,
      type: "payment",
      title: "Payment received",
      body: `Payment for ${order.number} was recorded. Open the order for the receipt.`,
      data: { orderNumber: order.number, status: "paid", kind: "payment_received" },
    });
  }

  if (assignedRider) {
    await notifyCustomer({
      customerId: input.customerId,
      type: "order",
      title: "Rider assigned",
      body: `${assignedRider.name} has been assigned to deliver your order ${order.number}.`,
      data: {
        orderNumber: order.number,
        riderName: assignedRider.name,
        status: order.status,
        kind: "rider_assigned",
      },
    });

    await notifyRiderInbox({
      riderId: assignedRider.id,
      userId: assignedRider.userId,
      type: "order",
      title: "New delivery order",
      body: `You have been assigned order ${order.number} from ${order.store.name}.`,
      // Leave userId null for customer checkout - stock log is system/order driven, not a desk staff edit.
      data: {
        orderNumber: order.number,
        storeId: order.storeId,
        status: order.status,
        action: "confirm",
      },
    });
  }

  return order;
}

export type BuyAgainLine = {
  sku: string;
  name: string;
  quantity: number;
  productId?: string;
  storeId?: string;
  price?: number;
  previousPrice?: number;
  stock?: number;
  rxRequired?: boolean;
  available: boolean;
  reason: string | null;
};

async function evaluateBuyAgainLine(input: {
  targetStoreId: string;
  sku: string;
  name: string;
  quantity: number;
  previousUnitPrice: number;
}): Promise<BuyAgainLine> {
  const product = await prisma.product.findFirst({
    where: {
      storeId: input.targetStoreId,
      sku: input.sku,
      held: false,
      onlineSale: true,
      published: true,
    },
  });
  if (!product) {
    return {
      sku: input.sku,
      name: input.name,
      quantity: input.quantity,
      previousPrice: input.previousUnitPrice,
      available: false,
      reason: "Not available at this store",
    };
  }
  const expired = isExpired(product.expiry);
  const enough = product.stock >= input.quantity;
  let reason: string | null = null;
  if (expired) reason = "Expired / restricted";
  else if (product.stock <= 0) reason = "Out of stock";
  else if (!enough) reason = "Not enough stock";
  else if (product.rxRequired) reason = null;
  return {
    sku: product.sku,
    name: product.name,
    quantity: input.quantity,
    productId: product.id,
    storeId: product.storeId,
    price: money(product.price),
    previousPrice: input.previousUnitPrice,
    stock: product.stock,
    rxRequired: product.rxRequired,
    available: !expired && enough,
    reason,
  };
}

export async function recheckBuyAgain(input: {
  customerId: string;
  orderNumber: string;
  storeId?: string;
  /** When set, only recheck this SKU (individual product buy again). */
  sku?: string;
}) {
  const order = await prisma.order.findFirst({
    where: { number: input.orderNumber, customerId: input.customerId },
    include: { items: true, store: true },
  });
  if (!order) throw new HttpError(404, "Order not found");
  const targetStoreId = input.storeId || order.storeId;
  const targetStore =
    targetStoreId === order.storeId
      ? order.store
      : await prisma.store.findUnique({ where: { id: targetStoreId } });
  const items = input.sku
    ? order.items.filter((item) => item.sku === input.sku)
    : order.items;
  if (input.sku && items.length === 0) {
    throw new HttpError(404, "That product was not on this order");
  }
  const lines: BuyAgainLine[] = [];
  for (const item of items) {
    lines.push(
      await evaluateBuyAgainLine({
        targetStoreId,
        sku: item.sku,
        name: item.name,
        quantity: item.quantity,
        previousUnitPrice: money(item.unitPrice),
      }),
    );
  }
  return {
    orderNumber: order.number,
    storeId: targetStoreId,
    storeName: targetStore?.name ?? order.store.name,
    lines,
  };
}

export function mapOrderDetail(order: {
  number: string;
  status: string;
  paymentStatus?: string;
  checkoutGroupId?: string | null;
  total: Prisma.Decimal;
  discount: Prisma.Decimal;
  deliveryType: string;
  paymentLabel: string;
  addressLine: string;
  addressJson?: Prisma.JsonValue | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryDistanceKm: number | null;
  createdAt: Date;
  productSubtotal: Prisma.Decimal;
  deliveryCharge: Prisma.Decimal;
  serviceCharge: Prisma.Decimal;
  bfpCharge: Prisma.Decimal;
  prescriptionNumber: string;
  paymentTransaction?: {
    transactionId: string;
    method: string;
    status: string;
    cardLast4: string;
    cardBrand: string;
    paidAt: Date | null;
  } | null;
  codExpectedAmount?: Prisma.Decimal | null;
  codCollectedAmount?: Prisma.Decimal | null;
  codCollectedAt?: Date | null;
  codCollectionNote?: string | null;
  deliveryOtpVerifiedAt?: Date | null;
  deliveryOtpExpiresAt?: Date | null;
  deliveryOtpSentAt?: Date | null;
  deliveryOtpAttempts?: number | null;
  deliveryOtpEmailStatus?: string | null;
  deliveryOtpEmailError?: string | null;
  deliveryOtpEmailSentAt?: Date | null;
  deliveryArrivedAt?: Date | null;
  deliveryOtpHash?: string | null;
  deliveredAt?: Date | null;
  podLat?: number | null;
  podLng?: number | null;
  podGpsVerified?: boolean | null;
  podGpsDistanceM?: number | null;
  deliveryFailedAt?: Date | null;
  deliveryFailReason?: string | null;
  pickupVerifiedAt?: Date | null;
  pickupVerifiedCodeNorm?: string | null;
  pickupVerifiedByRiderId?: string | null;
  deliveryProofs?: Array<{
    id: string;
    kind?: string;
    createdAt: Date;
    mimeType?: string;
    byteSize?: number;
    lat?: number | null;
    lng?: number | null;
    gpsVerified?: boolean;
    gpsDistanceM?: number | null;
    note?: string;
  }>;
  items: Array<{
    id?: string;
    name: string;
    sku: string;
    unitPrice: Prisma.Decimal;
    quantity: number;
    lineTotal: Prisma.Decimal;
    productId: string | null;
    product?: {
      imageUrl: string;
      rackLocation?: string | null;
      barcode?: string | null;
    } | null;
    productReview?: {
      id: string;
      rating: number;
      comment: string;
      photos: unknown;
      status: string;
      moderationNotes: string;
      createdAt: Date;
      updatedAt: Date;
    } | null;
  }>;
  charges?: Array<{
    kind: string;
    label: string;
    amount: Prisma.Decimal;
    mode: string;
    rate: Prisma.Decimal;
    percentBase: string | null;
  }>;
  store: {
    name: string;
    address: string;
    openUntil: string;
    phone: string;
    mapLat?: number | null;
    mapLng?: number | null;
  };
  rider?: { id: string; name: string; phone: string; vehicle: string } | null;
  activities?: Array<{
    label: string;
    detail: string;
    actor: string;
    createdAt: Date;
  }>;
}) {
  const pickup = order.deliveryType === "pickup";
  const pickupRank: Record<string, number> = {
    placed: 1,
    preparing: 2,
    ready_for_pickup: 3,
    collected: 4,
    cancelled: 0,
  };
  const deliveryRank: Record<string, number> = {
    placed: 1,
    preparing: 2,
    out_for_delivery: 3,
    delivered: 4,
    delivery_failed: 4,
    cancelled: 0,
  };
  const completed = (pickup ? pickupRank : deliveryRank)[order.status] ?? 1;
  const activities = (order.activities ?? [])
    .slice()
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((row) => ({
      label: row.label,
      detail: row.detail,
      actor: row.actor,
      at: row.createdAt.toISOString(),
    }));
  const activityTime = (index: number) => {
    const row = activities[index];
    if (!row) return null;
    return new Date(row.at).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  };
  return {
    id: order.number,
    status: order.status,
    paymentStatus:
      order.paymentStatus ??
      (isCodPaymentLabel(order.paymentLabel) ? "unpaid" : "paid"),
    checkoutGroupId: order.checkoutGroupId ?? null,
    total: money(order.total),
    discount: money(order.discount),
    deliveryType: order.deliveryType,
    paymentLabel: order.paymentLabel,
    transactionId: order.paymentTransaction?.transactionId ?? null,
    paymentMethod: order.paymentTransaction?.method ?? null,
    cardLast4: order.paymentTransaction?.cardLast4 || null,
    cardBrand: order.paymentTransaction?.cardBrand || null,
    paidAt: order.paymentTransaction?.paidAt?.toISOString() ?? null,
    cod: codPayload(order),
    deliveryVerification: {
      ...getDeliveryOtpPublicStatus(order),
      proofRequired: process.env.DELIVERY_PROOF_REQUIRED === "1",
      proofCount: order.deliveryProofs?.length ?? 0,
      photoCount: (order.deliveryProofs ?? []).filter(
        (p) =>
          (p as { kind?: string }).kind !== "signature" &&
          (p as { kind?: string }).kind !== "failed_evidence",
      ).length,
      signatureCount: (order.deliveryProofs ?? []).filter(
        (p) => (p as { kind?: string }).kind === "signature",
      ).length,
      signatureRequired: process.env.DELIVERY_SIGNATURE_REQUIRED !== "0",
      gpsRequired: process.env.DELIVERY_GPS_REQUIRED !== "0",
      gpsVerified:
        Boolean(order.podGpsVerified) ||
        (order.deliveryProofs ?? []).some(
          (p) => (p as { gpsVerified?: boolean }).gpsVerified,
        ),
      podLat: order.podLat ?? null,
      podLng: order.podLng ?? null,
      podGpsDistanceM: order.podGpsDistanceM ?? null,
      deliveryFailedAt: order.deliveryFailedAt?.toISOString() ?? null,
      deliveryFailReason: order.deliveryFailReason || "",
      deliveredAt: order.deliveredAt?.toISOString() ?? null,
    },
    deliveryProofs: (order.deliveryProofs ?? []).map((proof) => ({
      id: proof.id,
      kind: (proof as { kind?: string }).kind || "photo",
      createdAt: proof.createdAt.toISOString(),
      mimeType: proof.mimeType || "image/jpeg",
      byteSize: proof.byteSize ?? 0,
      lat: (proof as { lat?: number | null }).lat ?? null,
      lng: (proof as { lng?: number | null }).lng ?? null,
      gpsVerified: Boolean((proof as { gpsVerified?: boolean }).gpsVerified),
      gpsDistanceM:
        (proof as { gpsDistanceM?: number | null }).gpsDistanceM ?? null,
      note: (proof as { note?: string }).note || "",
    })),
    addressLine: order.addressLine,
    recipientName: String(order.recipientName ?? "").trim() || null,
    recipientPhone: String(order.recipientPhone ?? "").trim() || null,
    deliveryDistanceKm: order.deliveryDistanceKm,
    storeName: order.store.name,
    storeAddress: order.store.address,
    openUntil: order.store.openUntil,
    storePhone: order.store.phone,
    // Real pharmacy map coords only — never fabricate when unset.
    storeLatitude: order.store.mapLat ?? null,
    storeLongitude: order.store.mapLng ?? null,
    mapLat: order.store.mapLat ?? null,
    mapLng: order.store.mapLng ?? null,
    // Customer destination from addressJson GPS only — never invented.
    ...(() => {
      const dest = destinationCoordsFromAddressJson(order.addressJson);
      return {
        deliveryLatitude: dest.latitude,
        deliveryLongitude: dest.longitude,
      };
    })(),
    pickupVerification: {
      verified: Boolean(order.pickupVerifiedAt),
      verifiedAt: order.pickupVerifiedAt?.toISOString() ?? null,
      verifiedByRiderId: order.pickupVerifiedByRiderId ?? null,
    },
    riderName: order.rider?.name ?? null,
    riderPhone: order.rider?.phone ?? null,
    rider: order.rider
      ? {
          id: order.rider.id,
          name: order.rider.name,
          phone: order.rider.phone,
          vehicle: order.rider.vehicle,
        }
      : null,
    waitingForRider: !pickup && !order.rider,
    createdAt: order.createdAt.toISOString(),
    productSubtotal: money(order.productSubtotal),
    deliveryCharge: money(order.deliveryCharge),
    serviceCharge: money(order.serviceCharge),
    bfpCharge: money(order.bfpCharge),
    prescriptionNumber: order.prescriptionNumber || null,
    itemCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
    items: order.items.map((item) => {
      const rack = String(item.product?.rackLocation ?? "").trim();
      const barcode = String(item.product?.barcode ?? "").trim();
      return {
        id: item.id,
        productId: item.productId,
        name: item.name,
        sku: item.sku,
        imageUrl: item.product?.imageUrl ?? "",
        unitPrice: money(item.unitPrice),
        quantity: item.quantity,
        lineTotal: money(item.lineTotal),
        // Only expose real rack text from Product — empty string becomes null (never invent).
        rackLocation: rack || null,
        // Real product barcode for rider pickup scan UX (server still validates).
        barcode: barcode || null,
        productReview: item.productReview
          ? {
              id: item.productReview.id,
              rating: item.productReview.rating,
              comment: item.productReview.comment,
              photos: Array.isArray(item.productReview.photos)
                ? item.productReview.photos
                : [],
              status: item.productReview.status,
              moderationNotes: item.productReview.moderationNotes,
              canEdit: item.productReview.status !== "approved",
              createdAt: item.productReview.createdAt.toISOString(),
              updatedAt: item.productReview.updatedAt.toISOString(),
            }
          : null,
      };
    }),
    charges: (order.charges ?? []).map((charge) => ({
      kind: charge.kind,
      label: charge.label,
      amount: money(charge.amount),
      mode: charge.mode,
      rate: money(charge.rate),
      percentBase: charge.percentBase,
    })),
    activities,
    steps: pickup
      ? [
          {
            id: "confirmed",
            title: "Order confirmed",
            completed: completed >= 1,
            timeLabel: activityTime(0) ?? undefined,
          },
          {
            id: "packed",
            title: "Preparing for pickup",
            completed: completed >= 2,
            timeLabel: activityTime(1) ?? undefined,
          },
          {
            id: "ready",
            title: "Ready for pickup",
            completed: completed >= 3,
            timeLabel: activityTime(2) ?? undefined,
          },
          {
            id: "collected",
            title: "Collected",
            completed: completed >= 4,
            timeLabel: activityTime(3) ?? undefined,
          },
        ]
      : [
          {
            id: "confirmed",
            title: "Order placed",
            completed: completed >= 1,
            timeLabel: activityTime(0) ?? undefined,
          },
          {
            id: "packed",
            title: order.rider
              ? "Rider assigned"
              : "Waiting for rider assignment",
            completed: completed >= 2 || Boolean(order.rider),
            timeLabel: activityTime(1) ?? undefined,
          },
          {
            id: "on_way",
            title: "Picked up Â· On the way",
            completed: completed >= 3,
            timeLabel: activityTime(2) ?? undefined,
          },
          {
            id: "delivered",
            title: "Delivered",
            completed: completed >= 4,
            timeLabel: activityTime(3) ?? undefined,
          },
        ],
  };
}

function storeSectionHtml(
  detail: ReturnType<typeof mapOrderDetail>,
  currencyCode: string,
) {
  const fmt = (value: number) => formatAppMoney(value, currencyCode);
  const rows = detail.items
    .map(
      (item) =>
        `<tr><td>${item.name}</td><td>${item.quantity}</td><td>${fmt(item.unitPrice)}</td><td>${fmt(item.lineTotal)}</td></tr>`,
    )
    .join("");
  return `<section style="margin:20px 0;padding-bottom:16px;border-bottom:1px solid #e5e5e5">
  <h2 style="margin:0 0 6px;font-size:18px">${detail.storeName}</h2>
  <p class="muted" style="margin:0 0 8px">${detail.id} Â· ${detail.storeAddress}</p>
  <table><thead><tr><th>Product</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table>
  <p>Products: ${fmt(detail.productSubtotal)}<br/>Delivery: ${fmt(detail.deliveryCharge)}<br/>Service: ${fmt(detail.serviceCharge)}<br/>BFP: ${fmt(detail.bfpCharge)}<br/>Discount: ${fmt(detail.discount)}<br/><strong>Store total: ${fmt(detail.total)}</strong></p>
  </section>`;
}

export async function receiptHtml(
  detail: ReturnType<typeof mapOrderDetail>,
  related: Array<ReturnType<typeof mapOrderDetail>> = [],
) {
  const currency = await getActiveCurrencyConfig();
  const fmt = (value: number) => formatAppMoney(value, currency.code);
  const stores = [detail, ...related.filter((row) => row.id !== detail.id)];
  const combinedTotal =
    Math.round(stores.reduce((sum, row) => sum + row.total, 0) * 100) / 100;
  const splitNote =
    stores.length > 1
      ? `<p class="note"><strong>Multi-store checkout</strong> â€” ${stores.length} pharmacy orders in this receipt.</p>`
      : "";
  const recipient = [detail.recipientName, detail.recipientPhone]
    .filter(Boolean)
    .join(" Â· ");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt ${detail.id}</title>
  <style>
    :root{color-scheme:light}
    body{margin:0;background:#eeede9;color:#131315;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    .sheet{max-width:440px;margin:24px auto;background:#fff;border-radius:24px;padding:28px 24px;box-shadow:0 10px 30px rgba(17,17,17,.08)}
    .brand{display:flex;align-items:center;gap:12px;margin-bottom:18px}
    .mark{width:42px;height:42px;border-radius:14px;background:#171a18;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800}
    h1{margin:0;font-size:22px} .sub{color:#8a8a8e;font-size:13px;margin-top:2px}
    .meta{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:14px 0}
    .cell{background:#f5f5f3;border-radius:14px;padding:12px}
    .label{font-size:11px;font-weight:700;color:#a0a0a4;text-transform:uppercase}
    .value{font-size:13px;font-weight:600;margin-top:4px;text-transform:capitalize}
    .addr{border:1px solid #e5e5e5;border-radius:14px;padding:12px;margin:12px 0}
    table{width:100%;border-collapse:collapse;margin:12px 0} th,td{padding:8px 0;text-align:left;border-bottom:1px solid #e5e5e5;font-size:13px}
    th{color:#a0a0a4;font-size:11px;text-transform:uppercase}
    .totals p{display:flex;justify-content:space-between;margin:6px 0;font-size:13px}
    .grand{margin-top:16px;background:#171a18;color:#fff;border-radius:16px;padding:16px;display:flex;justify-content:space-between;align-items:center}
    .grand strong{font-size:22px}
    .pill{display:inline-block;background:#e6f7f5;color:#1f9a8c;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:700}
    .muted{color:#8a8a8e}.note{background:#e6f7f5;border-radius:12px;padding:10px 12px}
    .thanks{text-align:center;color:#8a8a8e;margin-top:18px;font-size:13px}
  </style></head>
  <body><div class="sheet">
    <div class="brand"><div class="mark">H</div><div><h1>Hera Pharmacy</h1><div class="sub">Official order receipt</div></div></div>
    <div class="meta">
      <div class="cell"><div class="label">Date</div><div class="value">${new Date(detail.createdAt).toLocaleString()}</div></div>
      <div class="cell"><div class="label">Payment</div><div class="value">${detail.paymentLabel} Â· ${detail.paymentStatus}${detail.transactionId ? ` Â· ${detail.transactionId}` : ""}</div></div>
    </div>
    <div class="addr">
      <div class="label">${detail.deliveryType === "pickup" ? "Pickup" : "Deliver to"}</div>
      ${recipient ? `<div class="value">${recipient}</div>` : ""}
      <div class="muted" style="margin-top:4px">${detail.addressLine || "Store pickup"}</div>
    </div>
    ${splitNote}
    ${stores.map((row) => storeSectionHtml(row, currency.code)).join("")}
    <div class="grand"><span class="muted" style="color:rgba(255,255,255,.75)">Final total</span><strong>${fmt(combinedTotal)}</strong></div>
    <p class="thanks">Thank you for choosing Hera</p>
  </div></body></html>`;
}

async function resolveCustomerAddressId(
  customerId: string,
  addressId?: string,
) {
  if (addressId) {
    const selected = await prisma.customerAddress.findFirst({
      where: { id: addressId, customerId },
    });

    if (!selected) {
      throw new HttpError(400, "Selected delivery address was not found");
    }

    if (!isEligiblePakistanAddress(selected)) {
      throw new HttpError(
        400,
        "Selected address is not eligible for delivery. Update it with a valid Pakistani address and map location.",
      );
    }

    return selected.id;
  }

  const savedAddresses = await prisma.customerAddress.findMany({
    where: { customerId },
    orderBy: [{ isDefault: "desc" }, { label: "asc" }],
  });

  const eligibleAddress = savedAddresses.find((address) =>
    isEligiblePakistanAddress(address),
  );

  return eligibleAddress?.id;
}

export async function planCheckoutSplit(input: {
  customerId: string;
  deliveryType: DeliveryType;
  items: { productId: string; quantity: number }[];
  promoCode?: string;
  prescriptionNumber?: string;
  addressId?: string;
}) {
  if (!input.items.length)
    throw new HttpError(400, "Cart is empty", "EMPTY_CART");
  const addressId =
    input.deliveryType === "pickup"
      ? undefined
      : await resolveCustomerAddressId(input.customerId, input.addressId);
  if (input.deliveryType !== "pickup" && !addressId) {
    throw new HttpError(400, "Select a saved delivery address");
  }
  const products = await prisma.product.findMany({
    where: { id: { in: input.items.map((item) => item.productId) } },
    include: { store: true },
  });
  const byId = new Map(products.map((product) => [product.id, product]));
  const groups = new Map<string, { productId: string; quantity: number }[]>();
  for (const item of input.items) {
    const product = byId.get(item.productId);
    if (!product)
      throw new HttpError(
        400,
        "A product in the cart was removed and cannot be ordered",
      );
    const list = groups.get(product.storeId) ?? [];
    list.push(item);
    groups.set(product.storeId, list);
  }

  const storePlans = [];
  for (const [storeId, items] of groups) {
    const quoted = await quoteOrder({
      storeId,
      addressId,
      deliveryType: input.deliveryType,
      items,
      promoCode: input.promoCode,
      prescriptionNumber: input.prescriptionNumber,
      customerId: input.customerId,
      enforceRx: false,
    });
    storePlans.push({
      storeId,
      storeName: quoted.store.name,
      storeAddress: quoted.store.address,
      items: quoted.lines.map((line) => ({
        productId: line.product.id,
        name: line.product.name,
        sku: line.product.sku,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        lineTotal: line.lineTotal,
      })),
      ...quoted.charges,
      etaMinutes: getDeliveryEtaMinutes(
        input.deliveryType,
        quoted.deliveryDistanceKm,
      ),
    });
  }

  const combinedTotal =
    Math.round(storePlans.reduce((sum, plan) => sum + plan.total, 0) * 100) /
    100;
  return {
    split: storePlans.length > 1,
    stores: storePlans,
    combinedTotal,
    message:
      storePlans.length > 1
        ? "Your cart ships from more than one pharmacy. Confirm the split to place both orders together."
        : null,
  };
}

export async function placeMultiStoreCheckout(input: {
  customerId: string;
  customerEmail?: string;
  idempotencyKey: string;
  deliveryType: DeliveryType;
  paymentLabel: string;
  paymentStatus?: "paid" | "unpaid";
  paymentTransactionId?: string;
  recipientName: string;
  recipientPhone: string;
  addressLine: string;
  addressId?: string;
  addressJson?: Prisma.InputJsonValue;
  items: { productId: string; quantity: number }[];
  promoCode?: string;
  prescriptionNumber?: string;
  confirmSplit?: boolean;
}) {
  const existing = await prisma.checkoutGroup.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
    include: {
      orders: {
        include: {
          items: true,
          charges: true,
          store: true,
          rider: true,
          paymentTransaction: true,
        },
      },
      paymentTransaction: true,
    },
  });
  if (existing) {
    return {
      checkoutGroupId: existing.id,
      orders: existing.orders,
      combinedTotal: existing.orders.reduce(
        (sum, order) => sum + money(order.total),
        0,
      ),
      reused: true,
      paymentTransaction: existing.paymentTransaction,
    };
  }

  const addressId =
    input.deliveryType === "pickup"
      ? undefined
      : await resolveCustomerAddressId(input.customerId, input.addressId);

  const plan = await planCheckoutSplit({
    customerId: input.customerId,
    deliveryType: input.deliveryType,
    items: input.items,
    promoCode: input.promoCode,
    prescriptionNumber: input.prescriptionNumber,
    addressId,
  });
  if (plan.split && !input.confirmSplit) {
    throw new HttpError(
      409,
      plan.message || "Confirm the multi-store split before placing orders",
      "CONFIRM_SPLIT",
    );
  }
  if (input.deliveryType !== "pickup" && !input.addressLine.trim()) {
    throw new HttpError(400, "Add a delivery address");
  }
  if (!input.recipientName.trim() || !input.recipientPhone.trim()) {
    throw new HttpError(400, "Add recipient name and phone number");
  }

  const isCod =
    /cash on delivery|^cod$/i.test(input.paymentLabel) ||
    input.paymentStatus === "unpaid";
  let paymentLabel = input.paymentLabel;
  let paymentStatus: "paid" | "unpaid" = isCod
    ? "unpaid"
    : input.paymentStatus === "unpaid"
      ? "unpaid"
      : "paid";
  let paymentTransactionId: string | undefined;

  if (input.paymentTransactionId) {
    const claimed = await claimPaymentForCheckout({
      customerId: input.customerId,
      paymentTransactionId: input.paymentTransactionId,
      expectedAmount: plan.combinedTotal,
      paymentLabel: input.paymentLabel,
    });
    paymentTransactionId = claimed.txn.id;
    paymentLabel = claimed.paymentLabel;
    paymentStatus = "paid";
  }

  const group = await prisma.checkoutGroup.create({
    data: {
      customerId: input.customerId,
      idempotencyKey: input.idempotencyKey,
      deliveryType: input.deliveryType,
      paymentLabel,
      recipientName: input.recipientName.trim(),
      recipientPhone: input.recipientPhone.trim(),
      addressLine: input.addressLine,
      addressJson: input.addressJson,
    },
  });

  const orders = [];
  try {
    for (const storePlan of plan.stores) {
      const order = await placeOrder({
        customerId: input.customerId,
        customerEmail: input.customerEmail,
        storeId: storePlan.storeId,
        addressId,
        deliveryType: input.deliveryType,
        paymentLabel,
        paymentStatus,
        paymentTransactionId,
        addressLine: input.addressLine,
        recipientName: input.recipientName,
        recipientPhone: input.recipientPhone,
        addressJson: input.addressJson,
        checkoutGroupId: group.id,
        items: storePlan.items.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
        })),
        promoCode: input.promoCode,
        prescriptionNumber: input.prescriptionNumber,
      });
      orders.push(order);
    }
  } catch (error) {
    // Leave a successful simulated payment reusable when no orders were created.
    if (orders.length === 0) {
      await prisma.checkoutGroup
        .delete({ where: { id: group.id } })
        .catch(() => undefined);
      if (paymentTransactionId) {
        await releasePaymentClaim(paymentTransactionId).catch(() => undefined);
      }
    }
    throw error;
  }

  if (paymentTransactionId) {
    await attachPaymentToCheckout({
      paymentTransactionId,
      checkoutGroupId: group.id,
      orderNumbers: orders.map((order) => order.number),
    });
  }

  const paymentTransaction = paymentTransactionId
    ? await prisma.paymentTransaction.findUnique({
        where: { id: paymentTransactionId },
      })
    : null;

  return {
    checkoutGroupId: group.id,
    orders,
    combinedTotal:
      Math.round(
        orders.reduce((sum, order) => sum + money(order.total), 0) * 100,
      ) / 100,
    reused: false,
    paymentTransaction,
  };
}

export type Tx = Prisma.TransactionClient;
