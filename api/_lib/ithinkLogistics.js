import fs from "node:fs";
import path from "node:path";

// Ensure environment variables are loaded in local serverless execution
const loadEnvFallback = () => {
  if (process.env.ITHINK_ACCESS_TOKEN && process.env.ITHINK_SECRET_KEY) return;
  try {
    const envPath = path.resolve(process.cwd(), ".env");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf8");
      content.split(/\r?\n/).forEach((line) => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("#") && trimmed.includes("=")) {
          const eqIdx = trimmed.indexOf("=");
          const key = trimmed.substring(0, eqIdx).trim();
          let val = trimmed.substring(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.substring(1, val.length - 1);
          }
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      });
    }
  } catch (e) {
    console.error("[iThinkLogistics] Error reading .env fallback:", e);
  }
};

loadEnvFallback();

export const DEFAULT_PICKUP_ADDRESS_ID = "127493";
export const DEFAULT_PICKUP_PINCODE = "401303";
export const DEFAULT_PICKUP_ADDRESS =
  "2KA BOUTIQUE, Shop No 82, Poonam Parkview, Yazoo Park, Global City, Virar West, Maharashtra, Mumbai - 401303";

const getConfig = () => {
  loadEnvFallback();
  return {
    accessToken: process.env.ITHINK_ACCESS_TOKEN,
    secretKey: process.env.ITHINK_SECRET_KEY,
    storeId: process.env.ITHINK_STORE_ID || "34522",
    pickupAddressId: DEFAULT_PICKUP_ADDRESS_ID,
    returnAddressId: DEFAULT_PICKUP_ADDRESS_ID,
    originPincode: DEFAULT_PICKUP_PINCODE,
    apiBase: "https://my.ithinklogistics.com/api_v3",
    trackBase: "https://api.ithinklogistics.com/api_v3"
  };
};

/**
 * Format Date to DD-MM-YYYY as required by iThink Logistics API.
 * Safely parses Date, Firestore Timestamp, Unix timestamp, or ISO string.
 * Defaults to current Date (e.g. when packed).
 */
const formatDate = (dateInput) => {
  let d;
  if (!dateInput) {
    d = new Date();
  } else if (dateInput instanceof Date && !isNaN(dateInput.getTime())) {
    d = dateInput;
  } else if (typeof dateInput?.toDate === "function") {
    d = dateInput.toDate();
  } else if (typeof dateInput === "object" && typeof dateInput.seconds === "number") {
    d = new Date(dateInput.seconds * 1000);
  } else if (typeof dateInput === "object" && typeof dateInput._seconds === "number") {
    d = new Date(dateInput._seconds * 1000);
  } else if (typeof dateInput === "number") {
    d = new Date(dateInput < 10000000000 ? dateInput * 1000 : dateInput);
  } else if (typeof dateInput === "string") {
    d = new Date(dateInput);
  } else {
    d = new Date();
  }

  if (!d || isNaN(d.getTime())) {
    d = new Date();
  }

  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = d.getFullYear();
  return `${day}-${month}-${year}`;
};

/**
 * Clean phone number to 10 digits
 */
const sanitizePhone = (phone, fallback = "9876543210") => {
  if (!phone) return fallback;
  const digits = String(phone).replace(/\D/g, "");
  if (!digits) return fallback;
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return fallback ? digits.padEnd(10, "0") : "";
};

/**
 * Create Forward Order Shipment in iThink Logistics
 * Called automatically after order placement or manually from Admin
 */
export async function createOrderShipment(order) {
  try {
    const config = getConfig();
    const addr = order.shippingAddress || {};
    const items = order.items || [];

    const baseOrderNumber = String(order.orderNumber || order.id || `ORD-${Date.now()}`);
    const rebookNum = Math.max(1, Number(order.rebookCount || 1));
    const orderNumber = order.isRebook ? `${baseOrderNumber}-R${rebookNum}` : baseOrderNumber;
    const customerName = String(order.customerName || addr.fullName || "Valued Customer").trim();
    const customerPhone = sanitizePhone(order.customerPhone || addr.phone);
    const customerEmail = String(order.customerEmail || "customer@tuka.co.in").trim();

    // Calculate weight & dimensions: allow custom override from admin pack form or default
    const totalItemsQty = items.reduce((sum, item) => sum + Number(item.quantity || 1), 0);
    const defaultWeight = Math.min(150, Math.max(0.5, totalItemsQty * 0.5)).toFixed(2);
    const finalWeight = String(Math.max(0.1, Number(order.packageWeight || order.weight || defaultWeight)).toFixed(2));
    const finalLength = String(Math.max(1, Math.round(Number(order.packageLength || order.length || 25))));
    const finalWidth = String(Math.max(1, Math.round(Number(order.packageWidth || order.width || 20))));
    const finalHeight = String(Math.max(1, Math.round(Number(order.packageHeight || order.height || 5))));

    const itemsSubtotal = items.reduce((sum, item) => {
      const qty = Math.max(1, Number(item.quantity || 1));
      const unit = Number(item.unitPrice ?? item.price ?? 0);
      return sum + (Number.isFinite(unit) ? unit * qty : 0);
    }, 0);
    const discountNum = Math.max(0, Number(order.discount || 0));
    const shippingNum = Math.max(0, Number(order.shipping || 0));
    const taxNum = Math.max(0, Number(order.tax || 0));
    const fallbackTotal = Math.max(0, (Number(order.subtotal || 0) || itemsSubtotal) + shippingNum + taxNum - discountNum);
    const rawOrderTotal = Number(order.total ?? order.totalAmount ?? 0);
    const resolvedTotalNum = rawOrderTotal > 0 ? rawOrderTotal : fallbackTotal;
    const totalAmount = resolvedTotalNum.toFixed(2);

    const isCod = (order.paymentMethod || "").toLowerCase().includes("cod") || order.paymentMethod === "Cash on Delivery (COD)";
    const paymentMode = isCod ? "COD" : "Prepaid";
    // For Prepaid orders, advance_amount and cod_amount must both be "0" per iThink API v3 spec;
    // sending totalAmount in advance_amount causes iThink to record Amount / net_payment as 0.00.
    const partialCodAdvance = isCod ? Math.max(0, Math.min(resolvedTotalNum, Number(order.advanceAmount || 0))) : 0;
    const advanceAmount = isCod ? (partialCodAdvance > 0 ? partialCodAdvance.toFixed(2) : "0") : "0";
    const codAmount = isCod ? Math.max(0, resolvedTotalNum - partialCodAdvance).toFixed(2) : "0";

    const mappedProducts = items.map((item, idx) => ({
      product_name: String(item.productName || item.name || `Handloom Saree ${idx + 1}`).slice(0, 100),
      product_sku: String(item.productId || `SKU-${idx + 1}`).slice(0, 50),
      product_quantity: String(item.quantity || 1),
      product_price: String(Number(item.unitPrice || item.price || 0).toFixed(2)),
      product_tax_rate: "5",
      product_hsn_code: "5208", // Handloom cotton textiles HSN
      product_discount: "0",
      product_img_url: item.productImage || item.image || ""
    }));

    if (mappedProducts.length === 0) {
      mappedProducts.push({
        product_name: "Bengal Handloom Traditional Saree",
        product_sku: "TUKA-SAREE",
        product_quantity: "1",
        product_price: totalAmount,
        product_tax_rate: "5",
        product_hsn_code: "5208",
        product_discount: "0",
        product_img_url: ""
      });
    }

    const destPin = String(addr.pincode || "").trim();
    const destCity = String(addr.city || "").trim();
    const destState = String(addr.state || "").trim();

    if (!destPin || destPin.length !== 6) {
      return {
        success: false,
        error: "Customer delivery pincode is missing or invalid. Please verify the shipping address before booking."
      };
    }

    const primaryAddress = [
      addr.houseNumber,
      addr.street || addr.address
    ].filter(Boolean).join(", ");
    const streetAddress = primaryAddress || [
      addr.locality,
      addr.landmark
    ].filter(Boolean).join(", ") || "Address on file";
    const altPhone = sanitizePhone(addr.altPhone || "", "");

    const payload = {
      data: {
        shipments: [
          {
            waybill: "",
            order: orderNumber,
            sub_order: "",
            order_date: formatDate(order.packedAt || order.packedDate || new Date()),
            total_amount: totalAmount,
            name: customerName,
            company_name: "",
            add: streetAddress.slice(0, 190),
            add2: (addr.locality || "").slice(0, 90),
            add3: (addr.landmark || "").slice(0, 90),
            pin: destPin,
            city: destCity,
            state: destState,
            country: "India",
            phone: customerPhone,
            alt_phone: altPhone,
            email: customerEmail,
            is_billing_same_as_shipping: "yes",
            billing_name: customerName,
            billing_company_name: "",
            billing_add: streetAddress.slice(0, 190),
            billing_add2: (addr.locality || "").slice(0, 90),
            billing_add3: (addr.landmark || "").slice(0, 90),
            billing_pin: destPin,
            billing_city: destCity,
            billing_state: destState,
            billing_country: "India",
            billing_phone: customerPhone,
            billing_alt_phone: altPhone,
            billing_email: customerEmail,
            products: mappedProducts,
            shipment_length: finalLength,
            shipment_width: finalWidth,
            shipment_height: finalHeight,
            weight: finalWeight,
            shipping_charges: shippingNum > 0 ? shippingNum.toFixed(2) : "0",
            giftwrap_charges: "0",
            transaction_charges: "0",
            total_discount: discountNum > 0 ? discountNum.toFixed(2) : "0",
            first_attemp_discount: "0",
            cod_charges: "0",
            advance_amount: advanceAmount,
            cod_amount: codAmount,
            payment_mode: paymentMode,
            reseller_name: "",
            eway_bill_number: "",
            gst_number: "",
            what3words: "",
            return_address_id: String(config.returnAddressId),
            api_source: "1",
            store_id: String(config.storeId)
          }
        ],
        pickup_address_id: String(config.pickupAddressId),
        access_token: config.accessToken,
        secret_key: config.secretKey,
        logistics: "", // Auto-assign best courier or left empty
        s_type: "",
        order_type: ""
      }
    };

    console.log(`[iThinkLogistics] Dispatching order ${orderNumber} to iThink Logistics...`);

    const response = await fetch(`${config.apiBase}/order/add.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const result = await response.json();
    console.log(`[iThinkLogistics] Order Add Response for ${orderNumber}:`, JSON.stringify(result));

    if (result.status === "success" || result.status_code === 200) {
      // Data object can be keyed by index e.g. data["1"] or data["0"] or array
      const shipmentData = result.data ? (result.data["1"] || result.data["0"] || Object.values(result.data)[0]) : null;

      if (shipmentData && shipmentData.waybill && (shipmentData.status === "Success" || shipmentData.status === "success" || shipmentData.status !== "error")) {
        const waybill = shipmentData.waybill || "";
        const trackingUrl = shipmentData.tracking_url || (waybill ? `https://www.ithinklogistics.com/track-order?tracking_number=${encodeURIComponent(waybill)}` : "");

        return {
          success: true,
          waybill,
          refnum: shipmentData.refnum || orderNumber,
          logisticName: shipmentData.logistic_name || "iThink Express Courier",
          trackingUrl,
          raw: result
        };
      } else {
        const remarkError = shipmentData?.remark || shipmentData?.message || result.html_message || result.message || "Courier assignment pending in iThink Logistics dashboard.";
        return {
          success: false,
          error: remarkError,
          raw: result
        };
      }
    }

    return {
      success: false,
      error: result.html_message || result.message || "Courier assignment pending in iThink Logistics dashboard.",
      raw: result
    };
  } catch (err) {
    console.error("[iThinkLogistics] createOrderShipment Error:", err);
    return {
      success: false,
      error: err.message || "Failed to communicate with iThink Logistics API."
    };
  }
}

/**
 * Track Shipment using iThink Logistics Live Tracking API
 */
export async function trackOrderShipment(awbNumber) {
  try {
    const config = getConfig();
    if (!awbNumber || String(awbNumber).trim() === "") {
      return { success: false, error: "AWB / Waybill number is required." };
    }

    const cleanAwb = String(awbNumber).trim();

    const payload = {
      data: {
        awb_number_list: cleanAwb,
        access_token: config.accessToken,
        secret_key: config.secretKey
      }
    };

    console.log(`[iThinkLogistics] Tracking AWB ${cleanAwb}...`);

    const response = await fetch(`${config.trackBase}/order/track.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const result = await response.json();
    const rawData = result.data && typeof result.data === "object" ? result.data : null;
    const directInfo = rawData ? (rawData[cleanAwb] || Object.values(rawData)[0]) : null;
    const info = directInfo && typeof directInfo === "object" ? directInfo : null;

    if (result.status_code === 200 && info && (info.current_status || info.logistic || info.scan_details || info.order_details || info.last_scan_details)) {
      const scanDetails = Array.isArray(info.scan_details) ? info.scan_details : [];
      const sortedScans = [...scanDetails].sort((a, b) => {
        const ta = new Date(a.scan_date_time || 0).getTime() || 0;
        const tb = new Date(b.scan_date_time || 0).getTime() || 0;
        return tb - ta;
      });
      const lastScan = info.last_scan_details || sortedScans[0] || null;
      const currentLocation =
        lastScan?.scan_location ||
        info.current_location ||
        info.hub_name ||
        "";

      const statusSignals = [
        info.current_status,
        info.current_status_code,
        info.order_details?.order_status,
        info.order_details?.status,
        lastScan?.status,
        lastScan?.remark,
        lastScan?.status_reason
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      const upperCode = String(info.current_status_code || "").toUpperCase();
      const isCancelled =
        statusSignals.includes("cancel") ||
        statusSignals.includes("void") ||
        upperCode === "CA" ||
        upperCode === "CN";

      return {
        success: true,
        awb: cleanAwb,
        courier: info.logistic || "iThink Logistics",
        orderNumber: info.order_details?.order_number || "",
        currentStatus: info.current_status || (isCancelled ? "Cancelled" : "Manifested"),
        statusCode: info.current_status_code || (isCancelled ? "CA" : "UD"),
        currentLocation,
        isCancelled,
        expectedDeliveryDate: info.expected_delivery_date || info.promise_delivery_date || null,
        lastScan,
        scans: sortedScans.map((s) => ({
          status: s.status,
          statusCode: s.status_code,
          location: s.scan_location,
          dateTime: s.scan_date_time,
          remark: s.remark,
          reason: s.status_reason
        })),
        trackingUrl: `https://www.ithinklogistics.com/track-order?tracking_number=${encodeURIComponent(cleanAwb)}`,
        customer: info.customer_details || null,
        orderDateTime: info.order_date_time || null,
        orderDetails: info.order_details || null,
        raw: info
      };
    }

    const errText =
      info?.message ||
      result.message ||
      result.html_message ||
      "No airway bill records found yet. Consignment may be in manifest processing.";
    const isCancelledErr = /cancel/i.test(errText);

    return {
      success: false,
      awb: cleanAwb,
      isCancelled: isCancelledErr,
      currentStatus: isCancelledErr ? "Cancelled" : undefined,
      error: errText
    };
  } catch (err) {
    console.error("[iThinkLogistics] trackOrderShipment Error:", err);
    return {
      success: false,
      error: err.message || "Failed to query tracking data from iThink Logistics."
    };
  }
}

/**
 * Check Real-time Rate, Courier Serviceability & Expected Delivery Date
 */
export async function checkRateAndServiceability({
  pincode,
  fromPincode = null,
  weight = 0.5,
  paymentMethod = "prepaid",
  orderTotal = 2000
}) {
  try {
    const config = getConfig();
    const destinationPin = String(pincode || "").trim();
    const originPin = String(fromPincode || config.originPincode || "401303").trim();

    if (!destinationPin || destinationPin.length !== 6) {
      return {
        isServiceable: false,
        error: "Please enter a valid 6-digit Indian Postal Pincode."
      };
    }

    const isCod = String(paymentMethod).toLowerCase().includes("cod");

    const payload = {
      data: {
        from_pincode: originPin,
        to_pincode: destinationPin,
        shipping_length_cms: "25",
        shipping_width_cms: "20",
        shipping_height_cms: "5",
        shipping_weight_kg: String(Math.max(0.5, Number(weight) || 0.5)),
        order_type: "forward",
        payment_method: isCod ? "cod" : "prepaid",
        product_mrp: String(Math.max(100, Number(orderTotal) || 2000)),
        access_token: config.accessToken,
        secret_key: config.secretKey
      }
    };

    const response = await fetch(`${config.apiBase}/rate/check.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const result = await response.json();

    if (result.status === "success" && Array.isArray(result.data) && result.data.length > 0) {
      const activeCouriers = result.data.filter((c) => {
        if (isCod) return c.cod === "Y";
        return c.prepaid === "Y";
      });

      const isServiceable = activeCouriers.length > 0;
      const expectedDays = result.expected_delivery_date || "3 to 5 Days";

      return {
        isServiceable,
        pincode: destinationPin,
        expectedDays,
        minEdd: result.edd_date?.min_edd || null,
        maxEdd: result.edd_date?.max_edd || null,
        courierCount: activeCouriers.length,
        couriers: activeCouriers.map((c) => ({
          name: c.logistic_name,
          serviceType: c.service_type,
          tatDays: c.delivery_tat,
          prepaid: c.prepaid === "Y",
          cod: c.cod === "Y"
        }))
      };
    }

    return {
      isServiceable: false,
      pincode: destinationPin,
      error: result.html_message || "Delivery is currently unavailable for this destination pincode."
    };
  } catch (err) {
    console.error("[iThinkLogistics] checkRateAndServiceability Error:", err);
    // Safe graceful fallback for network disruptions
    return {
      isServiceable: true,
      pincode,
      expectedDays: "3 to 5 Days",
      fallback: true
    };
  }
}

/**
 * Generate Shipment Printable Label (PDF)
 */
export async function getShippingLabel(awbNumbers, pageSize = "A4") {
  try {
    const config = getConfig();
    const payload = {
      data: {
        awb_numbers: Array.isArray(awbNumbers) ? awbNumbers.join(",") : String(awbNumbers),
        page_size: pageSize,
        access_token: config.accessToken,
        secret_key: config.secretKey
      }
    };

    const response = await fetch(`${config.apiBase}/shipping/label.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    return await response.json();
  } catch (err) {
    console.error("[iThinkLogistics] getShippingLabel Error:", err);
    return { status: "error", message: err.message };
  }
}

/**
 * Cancel Shipment in iThink Logistics
 */
export async function cancelShipment(awbNumbers) {
  try {
    const config = getConfig();
    const payload = {
      data: {
        awb_numbers: Array.isArray(awbNumbers) ? awbNumbers.join(",") : String(awbNumbers),
        access_token: config.accessToken,
        secret_key: config.secretKey
      }
    };

    const response = await fetch(`${config.apiBase}/order/cancel.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    return await response.json();
  } catch (err) {
    console.error("[iThinkLogistics] cancelShipment Error:", err);
    return { status: "error", message: err.message };
  }
}
