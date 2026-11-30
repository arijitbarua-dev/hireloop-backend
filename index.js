import express from 'express';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import Stripe from 'stripe';
import 'dotenv/config';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const app = express();
const port = process.env.PORT;

// middleware
app.use(express.json());
app.use(cors());

const myLogger = (req, res, next) => {
  console.log("Now hitting api", req.url, req.headers)
  next();
}

// MongoDB
const client = new MongoClient(process.env.MONGODB_URL);


export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectedClient = await connectToMongoDB();
const database = connectedClient.db("HireLoop");
const userCollection = database.collection("user");
const sessionCollection = database.collection("session");
const jobsCollection = database.collection("jobs");
const applicationsCollection = database.collection("applications");
const paymentsCollection = database.collection("payments");

app.get('/', (req, res) => {
  res.send('Hello World!');
});

// Auth middleware: resolves the bearer token to the user in `req.user`.
const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader ? authHeader.split(' ')[1] : null;
    if (!token) {
      return res.status(401).send({ status: 401, message: "Unauthorized" });
    }

    const session = await sessionCollection.findOne({ token });
    if (!session) {
      return res.status(401).send({ status: 401, message: "Unauthorized" });
    }

    // Expired sessions are not valid credentials.
    if (session.expiresAt && new Date(session.expiresAt).getTime() < Date.now()) {
      return res.status(401).send({ status: 401, message: "Session expired" });
    }

    const user = await findUserByIdentity(session.userId, null);
    if (!user) {
      return res.status(401).send({ status: 401, message: "Unauthorized" });
    }

    req.user = user;
    next();
  } catch (err) {
    console.error(err);
    res.status(500).send({ status: 500, message: "Authentication failed" });
  }
}

// Role gate — always used after verifyToken.
// e.g. app.get("/users", verifyToken, verifyAdmin, handler)
const verifyRole = (...roles) => async (req, res, next) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (!roles.includes(role)) {
    return res.status(403).send({ status: 403, message: "Forbidden", code: "FORBIDDEN" });
  }
  next();
}

const verifyAdmin = verifyRole('admin');

// Job ownership: admins and the creator can manage a job. Jobs created
// before recruiterId/recruiterEmail tracking have no owner and stay
// manageable by any recruiter (same rule the job list query uses).
const canManageJob = (user, job) => {
  if (!user || !job) return false;
  if (String(user.role || '').toLowerCase() === 'admin') return true;
  if (!job.recruiterId && !job.recruiterEmail) return true;

  const userId = String(user._id);
  const userEmail = String(user.email || '').trim().toLowerCase();

  return Boolean(
    (job.recruiterId && String(job.recruiterId) === userId) ||
    (job.recruiterEmail &&
      String(job.recruiterEmail).trim().toLowerCase() === userEmail)
  );
}

// Owner fields are always taken from the verified user, never from the body.
const ownerFrom = (user) => ({
  recruiterId: String(user._id),
  recruiterEmail: String(user.email || '').trim().toLowerCase(),
});

// user api (admin only)
app.get('/users', verifyToken, verifyAdmin, async (req, res) => {
  const cursor = userCollection.find({});
  const result = await cursor.toArray();
  res.send(result);
})


// get all jobs api
app.get('/jobs', async (req, res) => {
  try {
    const query = {};
    if (req.query) {
      if (req.query.jobType) {
        query.jobType = req.query.jobType;
      };
      if (req.query.remoteAllowed) {
        query.remoteAllowed = req.query.remoteAllowed === 'true';     
      };
      if (req.query.category){
        query.jobCategory = req.query.category;
      };
      if (req.query.recruiterId || req.query.recruiterEmail) {
        const ownerFilters = [
          // Include legacy jobs created before recruiterId/recruiterEmail tracking
          { recruiterId: null, recruiterEmail: null },
        ];
        if (req.query.recruiterId) {
          ownerFilters.push({ recruiterId: String(req.query.recruiterId) });
        }
        if (req.query.recruiterEmail) {
          ownerFilters.push({
            recruiterEmail: String(req.query.recruiterEmail).trim().toLowerCase(),
          });
        }
        query.$and = [...(query.$and || []), { $or: ownerFilters }];
      }
      if (req.query.search) {
        const search = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        query.$or = [
          {jobTitle: {$regex: search, $options: 'i'}},
          {companyName: {$regex: search, $options: 'i'}},
          {jobLocation: {$regex: search, $options: 'i'}},
          {responsibilities: {$regex: search, $options: 'i'}},
          {qualifications: {$regex: search, $options: 'i'}},
        ]
      }
    }

    // sort: newest first by default, or oldest / highest salary
    let sortSpec = { postedAt: -1 };
    if (req.query.sort === 'oldest') sortSpec = { postedAt: 1 };
    if (req.query.sort === 'salary') sortSpec = { maxSalary: -1 };

    const cursor = jobsCollection.find(query).sort(sortSpec);
    const result = await cursor.toArray();
    res.send(result);
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: 'Failed to fetch jobs' });
  }
})

// add job api (recruiter/admin only — owner comes from the token)
app.post("/jobs", verifyToken, verifyRole("recruiter", "admin"), async (req, res) => {
  try {
    const body = req.body;

    // basic validation
    const requiredFields = [
      "jobTitle",
      "companyName",
      "jobCategory",
      "jobType",
      "jobLocation",
      "deadline",
      "responsibilities",
      "qualifications",
    ];

    for (const field of requiredFields) {
      if (!body[field]) {
        return res.status(400).send({ error: `Missing field: ${field}` });
      }
    }

    const owner = ownerFrom(req.user);

    // normalize types so MongoDB stores clean data
    const job = {
      jobTitle: String(body.jobTitle).trim(),
      companyName: String(body.companyName).trim(),
      jobCategory: body.jobCategory,
      jobType: body.jobType,
      remoteAllowed: Boolean(body.remoteAllowed),
      jobLocation: String(body.jobLocation).trim(),
      deadline: new Date(body.deadline),
      minSalary: Number(body.minSalary) || 0,
      maxSalary: Number(body.maxSalary) || 0,
      frequency: body.frequency,
      responsibilities: body.responsibilities,
      qualifications: body.qualifications,
      recruiterId: owner.recruiterId,
      recruiterEmail: owner.recruiterEmail,
      status: "Active",
      applicants: 0,
      postedAt: new Date(),
    };

    const result = await jobsCollection.insertOne(job);
    res.status(201).send(result);
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to create job" });
  }
})

// delete job api (admin or the job's owner)
app.delete("/jobs/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ error: "Invalid job id" });
    }

    const job = await jobsCollection.findOne({ _id: new ObjectId(id) });
    if (!job) {
      return res.status(404).send({ error: "Job not found" });
    }

    if (!canManageJob(req.user, job)) {
      return res.status(403).send({ error: "You can only manage your own jobs" });
    }

    const result = await jobsCollection.deleteOne({ _id: new ObjectId(id) });

    if (result.deletedCount === 0) {
      return res.status(404).send({ error: "Job not found" });
    }

    res.send(result);
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to delete job" });
  }
})

// get single job by id
app.get("/jobs/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ error: "Invalid job id" });
    }

    const job = await jobsCollection.findOne({
      _id: new ObjectId(id),
    });

    if (!job) {
      return res.status(404).send({ error: "Job not found" });
    }

    res.send(job);
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to fetch job" });
  }
});

// update job api (admin or the job's owner)
app.put("/jobs/:id", verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body;

    if (!ObjectId.isValid(id)) {
      return res.status(400).send({ error: "Invalid job id" });
    }

    const existing = await jobsCollection.findOne({ _id: new ObjectId(id) });
    if (!existing) {
      return res.status(404).send({ error: "Job not found" });
    }

    if (!canManageJob(req.user, existing)) {
      return res.status(403).send({ error: "You can only manage your own jobs" });
    }

    const updatedJob = {
      jobTitle: String(body.jobTitle).trim(),
      companyName: String(body.companyName).trim(),
      jobCategory: body.jobCategory,
      jobType: body.jobType,
      remoteAllowed: Boolean(body.remoteAllowed),
      jobLocation: String(body.jobLocation).trim(),
      deadline: new Date(body.deadline),
      minSalary: Number(body.minSalary) || 0,
      maxSalary: Number(body.maxSalary) || 0,
      frequency: body.frequency,
      responsibilities: body.responsibilities,
      qualifications: body.qualifications,
    };

    const result = await jobsCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: updatedJob }
    );

    if (result.matchedCount === 0) {
      return res.status(404).send({ error: "Job not found" });
    }

    res.send({
      message: "Job updated successfully",
      result,
    });

  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to update job" });
  }
});

const ALLOWED_APPLICATION_STATUSES = [
  "Pending",
  "Review",
  "Shortlisted",
  "Interviewing",
  "Offered",
  "Rejected",
];

// get all applications across the signed-in recruiter's jobs
app.get(
  "/applications/recruiter",
  verifyToken,
  verifyRole("recruiter", "admin"),
  async (req, res) => {
    try {
      // Identity comes from the token, so a recruiter can only ever see
      // applications for their own jobs (plus owner-less legacy jobs).
      const owner = ownerFrom(req.user);

      const ownerFilters = [
        { recruiterId: null, recruiterEmail: null },
        { recruiterId: owner.recruiterId },
        { recruiterEmail: owner.recruiterEmail },
      ];

      const recruiterJobs = await jobsCollection
        .find({ $or: ownerFilters })
        .toArray();

      const jobIds = recruiterJobs.map((j) => String(j._id));
      const jobMap = new Map(recruiterJobs.map((j) => [String(j._id), j]));

      const rawApps = jobIds.length
        ? await applicationsCollection
            .find({ jobId: { $in: jobIds } })
            .sort({ appliedAt: -1 })
            .toArray()
        : [];

      const applications = rawApps.map((app) => {
        const job = jobMap.get(String(app.jobId));
        return {
          ...app,
          _id: String(app._id),
          jobTitle: job?.jobTitle ?? "Unknown Position",
          companyName: job?.companyName ?? "Unknown Company",
        };
      });

      res.send({ applications });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: "Failed to fetch recruiter applications" });
    }
  }
);

// get all applications for a specific job (recruiter view)
app.get(
  "/jobs/:id/applications",
  verifyToken,
  verifyRole("recruiter", "admin"),
  async (req, res) => {
    try {
      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
        return res.status(400).send({ error: "Invalid job id" });
      }

      const job = await jobsCollection.findOne({ _id: new ObjectId(id) });
      if (!job) {
        return res.status(404).send({ error: "Job not found" });
      }

      // Enforce ownership against the verified user (query params are ignored)
      if (!canManageJob(req.user, job)) {
        return res
          .status(403)
          .send({ error: "You do not have access to this job's applications" });
      }

      const applications = await applicationsCollection
        .find({ jobId: String(id) })
        .sort({ appliedAt: -1 })
        .toArray();

      res.send({ job, applications });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: "Failed to fetch job applications" });
    }
  }
);

// update an applicant's status (recruiter action)
app.patch(
  "/applications/:id/status",
  verifyToken,
  verifyRole("recruiter", "admin"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { status } = req.body;

      if (!ObjectId.isValid(id)) {
        return res.status(400).send({ error: "Invalid application id" });
      }

      if (!status || !ALLOWED_APPLICATION_STATUSES.includes(status)) {
        return res.status(400).send({ error: "Invalid application status" });
      }

      const application = await applicationsCollection.findOne({
        _id: new ObjectId(id),
      });
      if (!application) {
        return res.status(404).send({ error: "Application not found" });
      }

      // Only the recruiter who owns the job may change the status.
      if (ObjectId.isValid(String(application.jobId))) {
        const job = await jobsCollection.findOne({
          _id: new ObjectId(String(application.jobId)),
        });
        if (job && !canManageJob(req.user, job)) {
          return res.status(403).send({ error: "Forbidden" });
        }
      }

      await applicationsCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status, updatedAt: new Date() } }
      );

      res.send({
        success: true,
        applicationId: id,
        status,
      });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: "Failed to update application status" });
    }
  }
);

// get seeker applications, stats, and recent activities
// (seeker-only — identity comes from the token)
app.get(
  "/applications/seeker",
  verifyToken,
  verifyRole("seeker"),
  async (req, res) => {
    try {
      const identityFilters = [
        { userId: String(req.user._id) },
        { userEmail: String(req.user.email || "").trim().toLowerCase() },
      ];

    const rawApps = await applicationsCollection
      .find({ $or: identityFilters })
      .sort({ appliedAt: -1 })
      .toArray();

    const jobObjectIds = rawApps
      .map((app) => app.jobId)
      .filter((id) => ObjectId.isValid(String(id)))
      .map((id) => new ObjectId(String(id)));

    const jobs = jobObjectIds.length
      ? await jobsCollection.find({ _id: { $in: jobObjectIds } }).toArray()
      : [];

    const jobMap = new Map(jobs.map((j) => [String(j._id), j]));

    const applications = rawApps.map((app) => {
      const job = jobMap.get(String(app.jobId));
      return {
        _id: String(app._id),
        jobId: String(app.jobId),
        jobTitle: job?.jobTitle ?? "Unknown Position",
        companyName: job?.companyName ?? "Unknown Company",
        jobType: job?.jobType ?? "Full-time",
        jobLocation: job?.jobLocation ?? "",
        remoteAllowed: Boolean(job?.remoteAllowed),
        jobCategory: job?.jobCategory ?? null,
        status: app.status ?? "Applied",
        appliedAt: app.appliedAt,
        archived: Boolean(app.archived),
      };
    });

    const totalApplied = applications.length;
    const shortlisted = applications.filter(
      (a) => a.status.toLowerCase() === "shortlisted"
    ).length;
    const interviews = applications.filter((a) =>
      ["interview", "interviewing"].includes(a.status.toLowerCase())
    ).length;
    const offers = applications.filter((a) =>
      ["offered", "offer"].includes(a.status.toLowerCase())
    ).length;
    const positiveOutcomes = shortlisted + interviews + offers;
    const successRate =
      totalApplied > 0 ? Math.round((positiveOutcomes / totalApplied) * 100) : 0;

    // Build recent activities from applications + latest active jobs
    const appActivities = applications.slice(0, 4).map((app) => ({
      id: `app-${app._id}`,
      type: "status",
      role: app.jobTitle,
      company: app.companyName,
      statusText: app.status === "Pending" ? "Applied" : app.status,
      timestamp: app.appliedAt,
      jobId: app.jobId,
    }));

    const latestJobs = await jobsCollection
      .find({ status: { $ne: "Expired" } })
      .sort({ postedAt: -1 })
      .limit(2)
      .toArray();

    const jobAlerts = latestJobs.map((job) => ({
      id: `alert-${String(job._id)}`,
      type: "alert",
      role: job.jobTitle,
      company: job.companyName,
      timestamp: job.postedAt,
      jobId: String(job._id),
    }));

    const activities = [...appActivities, ...jobAlerts].sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    res.send({
      stats: {
        savedJobs: 0,
        totalApplied,
        shortlisted,
        interviews,
        offers,
        successRate,
      },
      applications,
      activities,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to fetch seeker applications" });
  }
});

// check if user already applied for a job
app.get("/applications/check", async (req, res) => {
  try {
    const { jobId, userId, userEmail } = req.query;
    if (!jobId || (!userId && !userEmail)) {
      return res.send({ applied: false });
    }

    const identityFilters = [];
    if (userId) identityFilters.push({ userId: String(userId) });
    if (userEmail) {
      identityFilters.push({ userEmail: String(userEmail).trim().toLowerCase() });
    }

    const existing = await applicationsCollection.findOne({
      jobId: String(jobId),
      $or: identityFilters,
    });

    res.send({ applied: Boolean(existing) });
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to check application" });
  }
});

// Plan limits & helpers (server-side source of truth)
const FREE_PLAN_MONTHLY_LIMIT = 3;
const PRO_PLAN_MONTHLY_LIMIT = 30;

const getMonthlyLimitForPlan = (planName, isPremium) => {
  if (!isPremium) return FREE_PLAN_MONTHLY_LIMIT;
  const normalized = String(planName || "").toLowerCase();
  if (normalized === "premium") return null; // unlimited
  if (normalized === "pro") return PRO_PLAN_MONTHLY_LIMIT;
  return null;
};

const findUserByIdentity = async (userId, userEmail) => {
  const filters = [];
  if (userId) {
    if (ObjectId.isValid(String(userId))) {
      filters.push({ _id: new ObjectId(String(userId)) });
    }
    filters.push({ id: String(userId) });
    filters.push({ _id: String(userId) });
  }
  if (userEmail) {
    filters.push({ email: String(userEmail).trim().toLowerCase() });
  }
  if (filters.length === 0) return null;
  return userCollection.findOne({ $or: filters });
};

const resolveUserSubscription = async (userId, userEmail) => {
  const user = await findUserByIdentity(userId, userEmail);
  if (!user) {
    return {
      user: null,
      isPremium: false,
      plan: "Free",
      planExpiresAt: null,
      monthlyLimit: FREE_PLAN_MONTHLY_LIMIT,
    };
  }

  const now = new Date();
  let isPremium = Boolean(user.premium);
  let plan = user.plan || (isPremium ? "Pro" : "Free");
  let planExpiresAt = user.planExpiresAt ? new Date(user.planExpiresAt) : null;

  // Auto-expire subscription in DB once 1-month window has passed
  if (isPremium && planExpiresAt && planExpiresAt <= now) {
    isPremium = false;
    plan = "Free";
    await userCollection.updateOne(
      { _id: user._id },
      {
        $set: {
          premium: false,
          plan: "Free",
          planStatus: "expired",
        },
      }
    );
  }

  return {
    user,
    isPremium,
    plan,
    planExpiresAt: planExpiresAt ? planExpiresAt.toISOString() : null,
    monthlyLimit: getMonthlyLimitForPlan(plan, isPremium),
  };
};

// count a seeker's applications this month (plan-aware limit check)
app.get("/applications/count", async (req, res) => {
  try {
    const { userId, userEmail } = req.query;

    if (!userId && !userEmail) {
      return res.status(400).send({ error: "userId or userEmail is required" });
    }

    const identityFilters = [];
    if (userId) identityFilters.push({ userId: String(userId) });
    if (userEmail) {
      identityFilters.push({ userEmail: String(userEmail).trim().toLowerCase() });
    }

    const sub = await resolveUserSubscription(userId, userEmail);

    // only applications from the current month count toward the limit
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const count = await applicationsCollection.countDocuments({
      $or: identityFilters,
      appliedAt: { $gte: startOfMonth },
    });

    const limit = sub.monthlyLimit;
    const remaining = limit === null ? null : Math.max(0, limit - count);
    const limitReached = limit !== null && count >= limit;

    res.send({
      count,
      limit,
      remaining,
      limitReached,
      plan: sub.plan,
      isPremium: sub.isPremium,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to count applications" });
  }
});

// apply for a job (seeker only — identity comes from the token)
app.post("/applications", verifyToken, verifyRole("seeker"), async (req, res) => {
  try {
    const { jobId } = req.body;

    if (!jobId || !ObjectId.isValid(String(jobId))) {
      return res.status(400).send({ error: "Invalid job id" });
    }

    const normalizedEmail = String(req.user.email || "").trim().toLowerCase();
    const normalizedUserId = String(req.user._id);
    const userName = req.user.name ? String(req.user.name).trim() : null;

    const job = await jobsCollection.findOne({ _id: new ObjectId(String(jobId)) });
    if (!job) {
      return res.status(404).send({ error: "Job not found" });
    }

    const identityFilters = [];
    if (normalizedUserId) identityFilters.push({ userId: normalizedUserId });
    if (normalizedEmail) identityFilters.push({ userEmail: normalizedEmail });

    const existing = await applicationsCollection.findOne({
      jobId: String(jobId),
      $or: identityFilters,
    });

    if (existing) {
      return res.status(409).send({ error: "You have already applied for this job" });
    }

    // Enforce monthly application limit from database plan
    const sub = await resolveUserSubscription(normalizedUserId, normalizedEmail);
    if (sub.monthlyLimit !== null) {
      const now = new Date();
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const monthlyCount = await applicationsCollection.countDocuments({
        $or: identityFilters,
        appliedAt: { $gte: startOfMonth },
      });
      if (monthlyCount >= sub.monthlyLimit) {
        return res.status(403).send({
          error: `Monthly application limit (${sub.monthlyLimit}) reached for your ${sub.plan} plan. Upgrade to apply to more jobs.`,
        });
      }
    }

    const application = {
      jobId: String(jobId),
      userId: normalizedUserId,
      userEmail: normalizedEmail,
      userName: userName ? String(userName).trim() : null,
      status: "Pending",
      appliedAt: new Date(),
    };

    const result = await applicationsCollection.insertOne(application);
    await jobsCollection.updateOne(
      { _id: new ObjectId(String(jobId)) },
      { $inc: { applicants: 1 } }
    );

    res.status(201).send({
      message: "Application submitted successfully",
      applicationId: result.insertedId,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: "Failed to submit application" });
  }
});

// get user's current subscription / premium status
app.get('/payments/status', async (req, res) => {
  try {
    const { userId, userEmail } = req.query;
    if (!userId && !userEmail) {
      return res.status(400).send({ error: 'userId or userEmail is required' });
    }

    const sub = await resolveUserSubscription(userId, userEmail);
    res.send({
      isPremium: sub.isPremium,
      plan: sub.plan,
      planExpiresAt: sub.planExpiresAt,
      monthlyLimit: sub.monthlyLimit,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: 'Failed to fetch payment status' });
  }
});

// get all payments (admin dashboard)
app.get('/payments', verifyToken, verifyAdmin, async (req, res) => {
  try {
    const cursor = paymentsCollection.find({}).sort({ payment_date: -1 });
    const result = await cursor.toArray();
    res.send(result);
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: 'Failed to fetch payments' });
  }
});

// payment related api
app.post('/payments/checkout-verify', async (req, res) => {
  try {
    const { sessionId, userId, userEmail } = req.body;

    if (!sessionId) {
      return res.status(400).send({ success: false, message: 'Session ID is required' });
    }

    const stripeSession = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['line_items'],
    });

    const {
      status,
      payment_status,
      customer_email,
      customer_details,
      metadata,
      payment_intent,
      amount_total,
    } = stripeSession;

    const sessionEmail = (customer_email || customer_details?.email || '').trim().toLowerCase();
    const sessionUserId = metadata?.userId || userId || null;

    // 1. Verify the Stripe session belongs to the requesting user
    if (userId && metadata?.userId && String(metadata.userId) !== String(userId)) {
      return res.status(403).send({
        success: false,
        message: 'Session does not belong to the current user',
      });
    }
    if (userEmail && sessionEmail && sessionEmail !== String(userEmail).trim().toLowerCase()) {
      return res.status(403).send({
        success: false,
        message: 'Session email does not match the current user',
      });
    }

    if (status !== 'complete' || payment_status !== 'paid') {
      return res.status(400).send({ success: false, message: 'Payment verification failed' });
    }

    // 2. Check if this sessionId was already verified (idempotent)
    const existingPayment = await paymentsCollection.findOne({ sessionId });
    if (existingPayment) {
      return res.send({
        success: true,
        alreadyVerified: true,
        message: 'Payment already verified',
        plan: existingPayment.planName,
        expiresAt: existingPayment.expiresAt,
      });
    }

    const planName =
      metadata?.planName ||
      stripeSession.line_items?.data?.[0]?.description?.replace(/^HireLoop\s+|\s+Plan$/g, '') ||
      'Pro';

    // 3. Ensure user cannot buy the same active plan before it expires
    const currentSub = await resolveUserSubscription(sessionUserId, sessionEmail || userEmail);
    if (
      currentSub.isPremium &&
      currentSub.plan.toLowerCase() === String(planName).toLowerCase() &&
      currentSub.planExpiresAt &&
      new Date(currentSub.planExpiresAt) > new Date()
    ) {
      return res.status(409).send({
        success: false,
        message: `You already have an active ${currentSub.plan} plan until ${currentSub.planExpiresAt}`,
      });
    }

    const now = new Date();
    const expiresAt = new Date(now);
    expiresAt.setMonth(expiresAt.getMonth() + 1);

    // 4. Insert verified payment into payments collection
    const payment = {
      sessionId,
      status,
      payment_status,
      customer_email: sessionEmail || userEmail || null,
      userId: sessionUserId,
      planName,
      amountTotal: typeof amount_total === 'number' ? amount_total / 100 : null,
      payment_date: now,
      expiresAt,
      payment_intent: typeof payment_intent === 'string' ? payment_intent : payment_intent?.id ?? null,
    };

    const result = await paymentsCollection.insertOne(payment);

    // 5. Update user record in MongoDB as premium with 1-month expiration
    let updateResult = null;
    if (currentSub.user) {
      updateResult = await userCollection.updateOne(
        { _id: currentSub.user._id },
        {
          $set: {
            premium: true,
            plan: planName,
            planStatus: 'active',
            planStartedAt: now,
            planExpiresAt: expiresAt,
          },
        }
      );
    }

    return res.send({
      success: true,
      plan: planName,
      expiresAt: expiresAt.toISOString(),
      result,
      updateResult,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).send({ success: false, message: 'Payment verification failed' });
  }
});

app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});

export default app;