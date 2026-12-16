const { ConcernModel } = require("../models/concern");
const Attendance = require("../models/Attendance");
const User = require("../models/User");
const Admin = require("../models/Admin");
const Client = require("../models/Client");
const Notification = require("../models/Notifications");
const moment = require('moment-timezone');
const { DAY_START_HOUR } = require("../utils/attendanceDay");
const { emitToUser, isUserOnline, triggerSoftRefresh } = require("../utils/socket");

const resolveUserEntity = async (id) => {
  if (!id) return null;
  return (
    (await User.findById(id)) ||
    (await Admin.findById(id)) ||
    (await Client.findById(id))
  );
};
// 📌 Submit a Concern (Book Leave, Forgot Clock Out, Employee Concern)
const submitConcern = async (req, res) => {
  try {
    const { concernType, message, ConcernDate, ActualPunchIn, ActualPunchOut, status } = req.body;
    const user_id = req.user.userId

    if (!user_id || !concernType || !message) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }

    const newConcern = new ConcernModel({
      user_id,
      concernType,
      message,
      ConcernDate: ConcernDate,
      ActualPunchIn,
      ActualPunchOut,
      status: status || "Pending",
      currenDate: new Date().toISOString().split("T")[0]
    });

    await newConcern.save();

    const reporter = await resolveUserEntity(user_id);
    const reporterName = reporter?.name || "User";
    // Only notify admins who are in scope for this employee AND actually
    // have access to the Concerns page — being in scope isn't enough on
    // its own; this used to notify every admin in the system regardless
    // of either.
    const { getAdminIdsForEmployee, filterAdminIdsByPermission } = require("../utils/adminScope");
    let adminIds = await getAdminIdsForEmployee(user_id, user_id);
    adminIds = await filterAdminIdsByPermission(adminIds, "concern", "access");

    if (adminIds.length > 0) {
      const { notifyUsers } = require("../utils/notifyUsers");
      await notifyUsers({
        userIds: adminIds,
        title: `New concern: ${concernType}`,
        description: `${reporterName} reported: ${message}`,
        type: "CONCERN",
        sender: user_id,
        pushData: { type: "concern", concernId: newConcern._id?.toString() },
      });
    }

    await triggerSoftRefresh("Concern");
    res.status(201).json({ success: true, message: "Concern submitted successfully", data: newConcern });

  } catch (error) {
    console.error("Error submitting concern:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

// 📌 Get All Concerns
const getAllConcerns = async (req, res) => {
  try {
    const { getAdminScope } = require("../utils/adminScope");
    const scope = await getAdminScope(req.user?.userId);

    let filter = {};
    if (scope && !scope.isSuperAdmin && !scope.allEmployees && scope.allowedEmployees.length > 0) {
      filter.user_id = { $in: scope.allowedEmployees };
    }

    const concerns = await ConcernModel.find(filter)
      .populate("user_id", "name email avatar")
      .sort({ createdAt: -1 });
    res.status(200).json({ success: true, concerns });
  } catch (error) {
    console.error("Error fetching concerns:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

const getPendingConcernsCount = async (req, res) => {
  try {
    const pendingCount = await ConcernModel.countDocuments({ status: "Pending" });
    res.status(200).json({ success: true, count: pendingCount });
  } catch (error) {
    console.error("Error fetching pending concerns count:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

// 📌 Get Concerns by User ID
const getConcernsByUser = async (req, res) => {
  try {
    const user_id = req.user.userId
    const concerns = await ConcernModel.find({ user_id }).sort({ createdAt: -1 });

    if (!concerns.length) {
      return res.status(404).json({ success: false, message: "No concerns found for this user" });
    }

    res.status(200).json({ success: true, concerns });
  } catch (error) {
    console.error("Error fetching user concerns:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

// 📌 Update Concern Status
const updateConcernStatus = async (req, res) => {
  try {
    const { concernId } = req.params;
    const { status } = req.body;

    if (!status) {
      return res.status(400).json({ success: false, message: "Status is required" });
    }

    const updatedConcern = await ConcernModel.findByIdAndUpdate(
      concernId,
      { status },
      { new: true }
    );

    if (!updatedConcern) {
      return res.status(404).json({ success: false, message: "Concern not found" });
    }
    // await triggerSoftRefresh("Concern");
    res.status(200).json({ success: true, message: "Concern updated successfully", data: updatedConcern });
  } catch (error) {
    console.error("Error updating concern:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

const approveConcern = async (req, res) => {
  try {
    const { user_id, concern_id } = req.params;

    // Find and update concern status
    const concern = await ConcernModel.findOne({ _id: concern_id, user_id: user_id });
    if (!concern) {
      return res.status(404).json({ message: "Concern not found or does not belong to this user" });
    }

    const { ConcernDate, concernType, ActualPunchIn, ActualPunchOut } = concern;

    // The date only matters for concerns that touch attendance (leave and
    // missing-punch corrections). A general concern can be approved without
    // one - it used to be rejected with "Concern date is missing".
    const parsedConcernDate = ConcernDate
      ? moment.tz(String(ConcernDate).slice(0, 10), "YYYY-MM-DD", true, "Asia/Kolkata")
      : null;
    const concernDateUTC = parsedConcernDate && parsedConcernDate.isValid()
      ? parsedConcernDate.format("YYYY-MM-DD")
      : null;

    // ── LEAVE concern — create/update attendance with Leave status ──────────
    const isLeave = concernType && concernType.toLowerCase().includes("leave");
    if (isLeave && !concernDateUTC) {
      return res.status(400).json({ message: "Leave date is missing" });
    }
    if (isLeave) {
      let attendance = await Attendance.findOne({ user_id, currentDate: concernDateUTC });
      if (attendance && attendance.punchIn) {
        // The employee actually punched in that day - an approved leave must
        // not rewrite a day they worked (it used to flip it to "Leave").
      } else if (attendance) {
        attendance.status = "Leave";
        attendance.workStatus = "Leave";
        attendance.leaveApproved = true;
        attendance.leaveStatus = "Approved";
        await attendance.save();
      } else {
        const user = await User.findById(user_id);
        attendance = new Attendance({
          user_id,
          currentDate: concernDateUTC,
          shiftType: user?.type || "Day",
          status: "Leave",
          workStatus: "Leave",
          punchIn: null,
          punchOut: null,
          workingTime: 0,
          isPunchedIn: false,
          leaveApproved: true,
          leaveStatus: "Approved",
          ip: "System Generated",
        });
        await attendance.save();
      }
      concern.status = "Approved";
      await concern.save();
      const approveNotification = await Notification.create({
        userId: user_id,
        title: "Leave Approved",
        description: `Your leave request for ${concern.ConcernDate} has been approved.`,
        type: "CONCERN_STATUS",
        sender: null,
      });
      if (isUserOnline(user_id)) {
        emitToUser(user_id, "receive-notification", {
          title: approveNotification.title,
          description: approveNotification.description,
          type: approveNotification.type,
          sender: approveNotification.sender,
          timestamp: approveNotification.createdAt,
        });
        await Notification.updateOne({ _id: approveNotification._id }, { $set: { isRead: true } });
      }
      // Same "Concern" type submitConcern broadcasts, and what Concern.jsx's
      // list-refresh listener actually checks for — was "Concern_Employee"
      // here, a different string the frontend never matched, so other
      // admins' concern list (and the sidebar badge, which doesn't filter
      // by type but is fixed for good measure) didn't live-update on
      // approve/reject.
      await triggerSoftRefresh("Concern");
      return res.status(200).json({
        message: "Leave approved and attendance updated",
        concern,
        attendance,
      });
    }

    // ── Everything that is not a leave ──────────────────────────────────────
    // If the employee supplied punch times with the concern, approving it
    // makes those times the day's punch-in / punch-out, replacing whatever
    // was recorded. Late / On Time is worked out from the approved punch-in.
    // A concern without times (general, "Other", "Forgot Clock" from the web)
    // changes nothing in attendance.
    //
    // ActualPunchIn / ActualPunchOut carry the employee's IST wall-clock time:
    //   - web portals send an ISO string whose clock fields ARE the wall time
    //     (the forms shift by the browser offset before toISOString), and its
    //     date part is the day the form was filled in, not the concern date;
    //   - the app sends "HH:mm".
    // So only the HH:mm is used, placed on the concern's attendance day.
    let attendance = null;
    const wallClock = (v) => {
      if (!v) return null;
      const str = String(v).trim();
      let m = moment(str, ["HH:mm", "H:mm", "hh:mm A", "h:mm A"], true);
      if (!m.isValid()) m = moment.parseZone(str, moment.ISO_8601, true);
      return m.isValid() ? { h: m.hours(), mi: m.minutes() } : null;
    };
    // Attendance day D runs DAY_START_HOUR on D to DAY_START_HOUR on D+1, so
    // a time before DAY_START_HOUR belongs to the next calendar day.
    const onAttendanceDay = (t) => {
      const m = moment.tz(concernDateUTC, "YYYY-MM-DD", "Asia/Kolkata").hour(t.h).minute(t.mi).second(0).millisecond(0);
      if (t.h < DAY_START_HOUR) m.add(1, "day");
      return m;
    };
    const isLateFor = (shiftType, m) => {
      const h = m.hour(), mi = m.minute();
      return (
        (shiftType === "Day" && (h > 10 || (h === 10 && mi > 40))) ||
        (shiftType === "Night" && (h > 20 || (h === 20 && mi > 10)))
      );
    };
    const workStatusFor = (mins) => (mins >= 420 ? "Full Day" : mins >= 300 ? "Half Day" : "Absent");

    const inTime = !isLeave && concernDateUTC ? wallClock(ActualPunchIn) : null;
    const outTime = !isLeave && concernDateUTC ? wallClock(ActualPunchOut) : null;

    if (inTime || outTime) {
      const user = await User.findOne({ _id: user_id });
      attendance = await Attendance.findOne({ user_id: user_id, currentDate: concernDateUTC });
      const shiftType = user?.type || attendance?.shiftType || "Day";

      const approvedIn = inTime ? onAttendanceDay(inTime) : null;
      const effectiveIn = approvedIn || (attendance?.punchIn ? moment(attendance.punchIn).tz("Asia/Kolkata") : null);
      let approvedOut = outTime ? onAttendanceDay(outTime) : null;
      // A punch-out at or before the punch-in is the next morning (night shift).
      if (approvedOut && effectiveIn && !approvedOut.isAfter(effectiveIn)) approvedOut.add(1, "day");

      if (effectiveIn) {
        if (!attendance) {
          attendance = new Attendance({
            user_id: user_id,
            currentDate: concernDateUTC,
            ip: "System Generated",
            leaveStatus: "Pending",
            leaveApproved: false,
          });
        }
        attendance.shiftType = shiftType;
        if (approvedIn) {
          attendance.punchIn = approvedIn.toDate();
          attendance.firstPunchIn = approvedIn.toDate();
          attendance.status = isLateFor(shiftType, approvedIn) ? "Late" : "On Time";
          if (attendance.leaveApproved) attendance.leaveApproved = false;
        }
        if (approvedOut) attendance.punchOut = approvedOut.toDate();

        const out = approvedOut || (attendance.punchOut ? moment(attendance.punchOut) : null);
        if (out && out.isAfter(effectiveIn)) {
          // Approved times define the whole day: one session, in to out.
          attendance.workingTime = out.diff(effectiveIn, "minutes");
          attendance.workStatus = workStatusFor(attendance.workingTime);
          attendance.isPunchedIn = false;
        } else if (approvedIn) {
          // Only a punch-in was approved and the day has no usable punch-out.
          attendance.workingTime = 0;
          attendance.workStatus = "Absent";
        }
        await attendance.save();
        await triggerSoftRefresh("Attendence");
      }
      // Only a punch-out was given and the day has no punch-in to pair it
      // with: there is nothing valid to record, so attendance is left alone.
    }
    concern.status = "Approved";
    await concern.save();
    const approveTitle = "Concern approved";
    const approveDescription = `Your ${concern.concernType || "concern"} for ${concern.ConcernDate || "the selected date"} was approved.`;
    const approveNotification = await Notification.create({
      userId: user_id,
      title: approveTitle,
      description: approveDescription,
      type: "CONCERN_STATUS",
      sender: null,
    });
    if (isUserOnline(user_id)) {
      emitToUser(user_id, "receive-notification", {
        title: approveNotification.title,
        description: approveNotification.description,
        type: approveNotification.type,
        sender: approveNotification.sender,
        timestamp: approveNotification.createdAt,
      });
      await Notification.updateOne(
        { _id: approveNotification._id },
        { $set: { isRead: true } }
      );
    }
    // console.log("approved")
    await triggerSoftRefresh("Concern");
    res.status(200).json({
      message: "Concern approved",
      concern,
      attendance,
    });

  } catch (error) {
    console.error("Error approving concern:", error);
    res.status(500).json({ message: "Server error", error });
  }
};

// Reject Concern only if both user_id and concern_id match
const rejectConcern = async (req, res) => {
  try {
    const { user_id, concern_id } = req.params;

    const concern = await ConcernModel.findOneAndUpdate(
      { _id: concern_id, user_id: user_id }, // Ensure both match
      { status: "Rejected" },
      { new: true }
    );

    if (!concern) {
      return res.status(404).json({ message: "Concern not found or does not belong to this user" });
    }
    const rejectTitle = "Concern rejected";
    const rejectDescription = `Your ${concern.concernType || "concern"} for ${concern.ConcernDate || "the selected date"} was rejected.`;
    const rejectNotification = await Notification.create({
      userId: user_id,
      title: rejectTitle,
      description: rejectDescription,
      type: "CONCERN_STATUS",
      sender: null,
    });
    if (isUserOnline(user_id)) {
      emitToUser(user_id, "receive-notification", {
        title: rejectNotification.title,
        description: rejectNotification.description,
        type: rejectNotification.type,
        sender: rejectNotification.sender,
        timestamp: rejectNotification.createdAt,
      });
      await Notification.updateOne(
        { _id: rejectNotification._id },
        { $set: { isRead: true } }
      );
    }
    await triggerSoftRefresh("Concern");
    res.status(200).json({ message: "Concern rejected successfully", concern });
  } catch (error) {
    res.status(500).json({ message: "Server error", error });
  }
};

module.exports = {
  submitConcern,
  getAllConcerns,
  getPendingConcernsCount,
  getConcernsByUser,
  updateConcernStatus,
  approveConcern,
  rejectConcern
};
