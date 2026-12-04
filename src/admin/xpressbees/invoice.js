import { fileURLToPath } from 'node:url';
﻿import PDFDocument from 'pdfkit';
import { QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database.js';
import { HttpError } from '../../shared/errors.js';
import { allocateDiscount, inclusiveTax } from './invoice-math.js';

const money = p => (p / 100).toFixed(2);
const date = value => new Intl.DateTimeFormat('en-IN', {timeZone:'Asia/Kolkata'}).format(new Date(value));
const paise = value => Math.round(Number(value) * 100);
const missing = field => new HttpError(409, 'Invoice requires ' + field + ' in the order snapshot.');
const small = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
function words(n) {
  if (n < 20) return small[n];
  for (const [size, label] of [[10000000,'crore'],[100000,'lakh'],[1000,'thousand'],[100,'hundred']]) {
    if (n >= size) return words(Math.floor(n/size))+' '+label+(n%size?' '+words(n%size):'');
  }
  return ['','','twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'][Math.floor(n/10)]+(n%10?' '+small[n%10]:'');
}

export async function renderInvoice(row, number) {
  const p = row.payload;
  const address = p.addressSnapshot || p.deliveryAddress;
  if (!address?.state || !p.items?.length) throw missing('delivery state and items');
  const interstate = !['maharashtra','mh','27'].includes(address.state.trim().toLowerCase());
  const gross = p.items.map(({quantity,snapshot}) => {
    if (!Number.isSafeInteger(quantity) || quantity < 1 || snapshot?.price == null) throw missing('quantity and unit price');
    return quantity * paise(snapshot.price);
  });
  const discounts = allocateDiscount(gross, paise(p.discount ?? 0));
  let taxes = 0;
  const rows = p.items.map(({snapshot,quantity}, i) => {
    const attrs = snapshot.attributes || {};
    const rate = attrs.tax_rate ?? snapshot.tax_rate;
    const hsn = attrs.hsn_code ?? snapshot.hsn_code;
    if (!hsn || rate == null || String(rate).trim()==='') throw missing('HSN and GST rate for '+snapshot.name);
    const total = gross[i]-discounts[i];
    const tax = inclusiveTax(total, Math.round(Number(rate)*100), interstate);
    taxes += tax.taxPaise;
    return [String(i+1),snapshot.name+'\nHSN '+hsn,money(Math.round(tax.taxablePaise/quantity)),String(quantity),money(tax.taxablePaise),
      interstate?rate+'%':Number(rate)/2+'%\n'+Number(rate)/2+'%',interstate?'IGST':'CGST\nSGST',
      interstate?money(tax.igstPaise):money(tax.cgstPaise)+'\n'+money(tax.sgstPaise),money(total)];
  });
  const delivery = paise(p.delivery ?? 0), handling = paise(p.handling ?? 0);
  const total = gross.reduce((sum,v,i)=>sum+v-discounts[i],delivery+handling);
  if (!Number.isSafeInteger(total) || total < 0 || total !== Number(row.amount_paise)) throw missing('item amounts matching the order total');
  const doc = new PDFDocument({size:'A4',margin:36,info:{Title:'Invoice '+number}});
  const chunks = [];
  const result = new Promise((resolve,reject)=>{ doc.on('data',chunk=>chunks.push(chunk)); doc.on('end',()=>resolve(Buffer.concat(chunks))); doc.on('error',reject); });
  const purple = '#652B83';
  const ink = '#252032';
  const muted = '#696171';
  const seller = 'VISION55 MEGACARE PRIVATE LIMITED';
  doc.image(fileURLToPath(new URL('./assets/merabetta-logo.png', import.meta.url)), 36, 30, {fit:[154,110]});
  doc.fillColor(purple).font('Helvetica-Bold').fontSize(22)
    .text('TAX INVOICE', 300, 42, {width:259,align:'right'});
  doc.fillColor(muted).font('Helvetica').fontSize(10)
    .text(number,300,72,{width:259,align:'right'})
    .text('Issued '+date(row.shipment_date),300,88,{width:259,align:'right'});
  doc.moveTo(36,155).lineTo(559,155).lineWidth(2).strokeColor(purple).stroke();
  const dest = [address.line1,address.line2,address.city,address.state,address.postalCode].filter(Boolean).join(', ');
  const billing = p.billingAddress;
  const billAddress = billing
    ? [billing.line1,billing.line2,billing.city,billing.state,billing.postalCode].filter(Boolean).join(', ')
    : p.address || dest;
  function addressBlock(title, text, x, y, width) {
    doc.fillColor(purple).font('Helvetica-Bold').fontSize(8).text(title,x,y,{width});
    doc.fillColor(ink).font('Helvetica').fontSize(9).text(text,x,y+17,{width,lineGap:3});
    return doc.y;
  }
  const sellerBottom = addressBlock('SOLD BY', seller+'\nShop No. 6, Soham Riveria, Near Sun Planet\nPune, Maharashtra 411051\nPAN  AALCV9197M\nGSTIN  27AALCV9197M1Z5',36,177,248);
  const billingBottom = addressBlock('BILL TO',[p.orderedBy?.name,billAddress].filter(Boolean).join('\n'),310,177,249);
  const shippingBottom = addressBlock('SHIP TO',[address.name || p.recipient?.name || p.orderedBy?.name,p.address || dest,'Place of supply  '+address.state].filter(Boolean).join('\n'),310,billingBottom+19,249);
  const referenceY = Math.max(sellerBottom,shippingBottom)+22;
  doc.roundedRect(36,referenceY,523,62,5).fill('#F5F0F8');
  doc.fillColor(muted).fontSize(8).text('ORDER NUMBER',48,referenceY+12,{width:235});
  doc.fillColor(ink).font('Helvetica-Bold').fontSize(9).text(row.id,48,referenceY+27,{width:235});
  doc.fillColor(muted).font('Helvetica').fontSize(8).text('AWB / TRACKING',310,referenceY+12,{width:230});
  doc.fillColor(ink).font('Helvetica-Bold').fontSize(9).text(row.awb,310,referenceY+27,{width:230});
  doc.fillColor(muted).font('Helvetica').fontSize(8).text('Order date  '+date(row.created_at),48,referenceY+44,{width:235});
  doc.text('Amounts in INR',310,referenceY+44,{width:230,align:'right'});
  doc.x=36;
  doc.y=referenceY+80;
  const data = [['No.','Description / HSN','Unit net','Qty','Net','Rate','Type','Tax','Total'],...rows];
  for (const [label,value] of [['Delivery',delivery],['Handling',handling]]) {
    if(value) data.push(['',label,'','','','','','',money(value)]);
  }
  data.push(['','TOTAL','','','','','',money(taxes),money(total)]);
  doc.fillColor(ink).font('Helvetica').fontSize(8);
  doc.table({
    columnStyles:[23,139,48,25,53,40,43,52,100],
    defaultStyle:{padding:4,border:0.5,borderColor:'#DED6E5'},
    rowStyles: i => i===0
      ? {backgroundColor:purple,textColor:'#FFFFFF',font:{family:'Helvetica-Bold'}}
      : i===data.length-1
        ? {backgroundColor:'#F5F0F8',font:{family:'Helvetica-Bold'}}
        : {backgroundColor:i%2===0?'#FAF9FB':'#FFFFFF'},
    data
  });
  if(doc.y>650)doc.addPage();
  doc.moveDown().fillColor(muted).font('Helvetica').fontSize(8).text('AMOUNT IN WORDS',36,doc.y+10);
  doc.fillColor(ink).fontSize(10).text(words(Math.floor(total/100))+' rupees'+(total%100?' and '+words(total%100)+' paise':'')+' only',36,doc.y+6,{width:523});
  doc.moveDown(2).font('Helvetica-Bold').fontSize(9).text('For '+seller,{align:'right',width:523});
  doc.moveDown(3).fillColor(muted).font('Helvetica').fontSize(9).text('Authorised signatory',{align:'right',width:523});
  doc.end();
  return result;
}

export async function invoicePdf(req,res) {
  const id=req.validatedParams.id;
  const pdf = await sequelize.transaction(async transaction => {
    const opts={replacements:{id},transaction,type:QueryTypes.SELECT};
    const [row]=await sequelize.query("SELECT o.id,o.payload,o.amount_paise,o.created_at,s.created_at AS shipment_date,s.awb FROM orders o JOIN xpressbees_shipments s ON s.order_id=o.id WHERE o.id=:id AND s.state='booked' AND s.awb IS NOT NULL FOR UPDATE OF s",opts);
    if (!row) throw new HttpError(409,'A booked shipment with an AWB is required.');
    const [saved]=await sequelize.query('SELECT pdf FROM courier_invoices WHERE order_id=:id',opts);
    if (saved) return saved.pdf;
    const [seq]=await sequelize.query("SELECT nextval('courier_invoice_numbers') AS n",opts);
    const number='MB-'+seq.n;
    const bytes=await renderInvoice(row,number);
    await sequelize.query('INSERT INTO courier_invoices(order_id,number,pdf) VALUES($1,$2,$3)',{bind:[id,number,bytes],transaction});
    return bytes;
  });
  res.set({'Cache-Control':'private, no-store','Content-Type':'application/pdf','Content-Disposition':'inline; filename="Invoice-'+id+'.pdf"'}).send(pdf);
}
