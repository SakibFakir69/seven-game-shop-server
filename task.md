

after complete code fix all bug and issue

যেসব জায়গায় সমস্যা আছে
1. Payment submission race condition
Critical

তোমার submitPayment() প্রথমে order check করে, তারপর update করে। এই দুই কাজের মাঝখানে Admin confirm করতে পারে।

Fix: Update query-তেও atomic condition ব্যবহার করবে। Payment submit হলে status submitted করবে।

2. Admin unpaid order confirm করতে পারে
Critical

তোমার confirm() শুধু payment_status = pending check করছে। Customer TrxID submit না করলেও admin confirm করতে পারবে।

Fix: payment_status = submitted ছাড়া confirm করা যাবে না।

3. Client price manipulation
Critical

createPending(dto) সরাসরি dto.price গ্রহণ করছে।

Customer API request পরিবর্তন করে ৳500-এর package ৳5-এ order করতে পারে।

Fix: Backend-এ database থেকে package price এবং product key verify করবে।

4. Webhook status handling
High

তোমার current handler-এ delivered ছাড়া সব status failed হয়ে যাচ্ছে।

Fix: pending, processing, delivered, failed আলাদাভাবে map করবে।

5. Duplicate order delivery
High

RechargeGame order তৈরি হওয়ার পর Supabase update fail করলে তোমার catch block delivery failed লিখে দিতে পারে, যদিও provider order তৈরি হয়ে গেছে।

Fix: Provider order ID এবং request state safely reconcile করবে। Blind retry করবে না।

6. Customer order security
Critical

getOne(id) শুধু order ID দিয়ে order return করে।

Fix: Authenticated customer-এর ID দিয়ে ownership verify করবে।

1. read auth
2. order system

