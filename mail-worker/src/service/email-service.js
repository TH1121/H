import orm from '../entity/orm';
import email from '../entity/email';
import { emailListColumns, emailBriefColumns, EMAIL_LIST_TEXT_LEN } from '../lib/email-list-columns';
import { attConst, emailConst, isDel, settingConst } from '../const/entity-const';
import { and, desc, eq, gt, inArray, notInArray, lt, count, asc, sql, ne, or, like, lte, gte } from 'drizzle-orm';
import { star } from '../entity/star';
import settingService from './setting-service';
import accountService from './account-service';
import BizError from '../error/biz-error';
import emailUtils from '../utils/email-utils';
import fileUtils from '../utils/file-utils';
import { Resend } from 'resend';
import attService from './att-service';
import { parseHTML } from 'linkedom';
import userService from './user-service';
import roleService from './role-service';
import user from '../entity/user';
import starService from './star-service';
import dayjs from 'dayjs';
import kvConst from '../const/kv-const';
import { t } from '../i18n/i18n'
import domainUtils from '../utils/domain-uitls';
import account from "../entity/account";
import { att } from '../entity/att';
import telegramService from './telegram-service';
import userContext from '../security/user-context';
import permService from './perm-service';

const emailService = {

	async list(c, params, userId) {

		let { emailId, type, accountId, size, timeSort, allReceive, full, address, startTime, endTime, unread, opened, spam } = params;

		size = Number(size);
		type = Number(type);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);
		accountId = Number(accountId);
		allReceive = Number(allReceive);
		full = Number(full);

		if (isNaN(type)) {
			type = 0;
		}

		if (isNaN(accountId)) {
			throw new BizError(t('emptyAccountId'));
		}

		if (isNaN(size)) {
			size = 10;
		}

		if (isNaN(full)) {
			full = 1;
		}

		full = full === 1;

		if (size > 50) {
			size = 50;
		}

		if (isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			allReceive = accountRow.allReceive;
		}

		const filterOpts = { userId, accountId, type, allReceive, emailId, timeSort, address, startTime, endTime, unread, opened, spam };
		const filters = this.emailListFilters(filterOpts);
		const countFilters = this.emailListFilters({ ...filterOpts, withCursor: false });
		const columns = full ? emailListColumns : emailBriefColumns;

		const query = orm(c)
			.select({
				...columns,
				starId: star.starId
			})
			.from(email)
			.leftJoin(
				star,
				and(
					eq(star.emailId, email.emailId),
					eq(star.userId, userId)
				)
			)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(and(...filters));

		if (timeSort) {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		const listQuery = query.limit(size).all();

		const totalQuery = orm(c).select({ total: count() }).from(email)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(and(...countFilters))
			.get();

		const latestEmailQuery = orm(c).select({
			emailId: email.emailId,
			accountId: email.accountId,
			userId: email.userId,
		}).from(email).where(
			and(
				eq(email.userId, userId),
				eq(email.type, type),
				eq(email.isDel, isDel.NORMAL),
				allReceive ? undefined : eq(email.accountId, accountId)
			))
			.orderBy(desc(email.emailId)).limit(1).get();

		let [list, totalRow, latestEmail] = await Promise.all([listQuery, totalQuery, latestEmailQuery]);

		list = list.map(item => ({
			...item,
			isStar: item.starId != null ? 1 : 0
		}));

		if (full) {
			await this.emailAddAtt(c, list);
		} else {
			this.applyListText(list);
		}

		if (!latestEmail) {
			latestEmail = {
				emailId: 0,
				accountId: accountId,
				userId: userId,
			}
		}

		return { list, total: totalRow.total, latestEmail };
	},

	toListText(item) {
		const raw = emailUtils.formatText(item.text) || emailUtils.htmlToText(item.content);
		return raw.replace(/\s+/g, ' ').trim().slice(0, EMAIL_LIST_TEXT_LEN);
	},

	applyListText(list) {
		for (const item of list) {
			item.listText = this.toListText(item);
			delete item.text;
			delete item.content;
		}
		return list;
	},

	emailListFilters({ userId, accountId, type, allReceive, emailId, timeSort, address, startTime, endTime, unread, opened, spam, withCursor = true }) {
		const conditions = [
			eq(email.userId, userId),
			eq(email.type, type),
			eq(email.isDel, isDel.NORMAL),
			eq(account.isDel, isDel.NORMAL),
		];
		if (!allReceive) {
			conditions.push(eq(email.accountId, accountId));
		}
		this.appendListExtraFilters(conditions, { type, address, startTime, endTime, unread, opened, spam });
		if (withCursor && emailId) {
			conditions.push(timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId));
		}
		return conditions;
	},

	appendListExtraFilters(conditions, { type, address, startTime, endTime, unread, opened, spam }) {
		const addr = typeof address === 'string' ? address.trim() : '';
		if (addr) {
			const like = addr + '%';
			if (Number(type) === emailConst.type.SEND || type === 'send') {
				conditions.push(
					or(
						sql`${email.toEmail} COLLATE NOCASE LIKE ${like}`,
						sql`${email.toName} COLLATE NOCASE LIKE ${like}`,
					)
				);
			} else if (Number(type) === emailConst.type.RECEIVE || type === 'receive') {
				conditions.push(
					or(
						sql`${email.sendEmail} COLLATE NOCASE LIKE ${like}`,
						sql`${email.name} COLLATE NOCASE LIKE ${like}`,
					)
				);
			} else {
				conditions.push(
					or(
						sql`${email.sendEmail} COLLATE NOCASE LIKE ${like}`,
						sql`${email.toEmail} COLLATE NOCASE LIKE ${like}`,
						sql`${email.name} COLLATE NOCASE LIKE ${like}`,
						sql`${email.toName} COLLATE NOCASE LIKE ${like}`,
					)
				);
			}
		}
		if (startTime) {
			conditions.push(gte(email.createTime, `${startTime}`));
		}
		if (endTime) {
			conditions.push(lte(email.createTime, `${endTime}`));
		}
		if (unread === 0 || unread === 1 || unread === '0' || unread === '1') {
			conditions.push(eq(email.unread, Number(unread)));
		}
		if (opened === 0 || opened === 1 || opened === '0' || opened === '1') {
			conditions.push(eq(email.opened, Number(opened)));
		}
		// spam: 1=仅垃圾, all=含垃圾, 其他默认排除垃圾
		if (spam === '1' || spam === 1 || type === 'spam') {
			conditions.push(eq(email.isSpam, emailConst.isSpam.SPAM));
		} else if (spam !== 'all') {
			conditions.push(eq(email.isSpam, emailConst.isSpam.NORMAL));
		}
	},

	allEmailListFilters({ emailId, name, subject, accountEmail, userEmail, type, timeSort, address, startTime, endTime, unread, opened, spam, withCursor = true }) {
		const conditions = [];

		if (type === 'send') {
			conditions.push(eq(email.type, emailConst.type.SEND));
		}

		if (type === 'receive') {
			conditions.push(eq(email.type, emailConst.type.RECEIVE));
		}

		if (type === 'spam') {
			conditions.push(eq(email.type, emailConst.type.RECEIVE));
		}

		if (type === 'delete') {
			conditions.push(eq(email.isDel, isDel.DELETE));
		}

		if (type === 'noone') {
			conditions.push(eq(email.status, emailConst.status.NOONE));
		}

		if (userEmail) {
			conditions.push(sql`${user.email} COLLATE NOCASE LIKE ${userEmail + '%'}`);
		}

		if (accountEmail) {
			conditions.push(
				or(
					sql`${email.toEmail} COLLATE NOCASE LIKE ${accountEmail + '%'}`,
					sql`${email.sendEmail} COLLATE NOCASE LIKE ${accountEmail + '%'}`,
				)
			);
		}

		if (name) {
			conditions.push(sql`${email.name} COLLATE NOCASE LIKE ${name + '%'}`);
		}

		if (subject) {
			conditions.push(sql`${email.subject} COLLATE NOCASE LIKE ${subject + '%'}`);
		}

		this.appendListExtraFilters(conditions, { type, address, startTime, endTime, unread, opened, spam });

		if (withCursor && emailId) {
			conditions.push(timeSort ? gt(email.emailId, emailId) : lt(email.emailId, emailId));
		}

		return conditions;
	},

	async delete(c, params, userId) {
		const { emailIds } = params;
		const emailIdList = emailIds.split(',').map(Number);
		const { syncDelete } = await settingService.query(c);

		if (syncDelete === settingConst.syncDelete.OPEN) {
			const owned = await orm(c).select({ emailId: email.emailId }).from(email)
				.where(and(eq(email.userId, userId), inArray(email.emailId, emailIdList)))
				.all();
			const ownedIds = owned.map(row => row.emailId);
			if (ownedIds.length) {
				await this.physicsDelete(c, { emailIds: ownedIds.join(',') });
			}
			return;
		}

		await orm(c).update(email).set({ isDel: isDel.DELETE }).where(
			and(
				eq(email.userId, userId),
				inArray(email.emailId, emailIdList)))
			.run();
	},

	receive(c, params, cidAttList, r2domain) {
		params.content = this.imgReplace(params.content, cidAttList, r2domain)
		return orm(c).insert(email).values({ ...params }).returning().get();
	},

	//邮件发送
	async send(c, params, userId) {

		let {
			accountId, //发送账号id
			name, //发件人名字
			sendType, //发件类型
			emailId, //邮件id，如果是回复邮件会带
			receiveEmail, //收件人邮箱
			text, //邮件纯文本
			content, //邮件内容
			subject, //邮件标题
			attachments = [], //附件
			skipOpenTrack = false // 事务/开放 API 发信可跳过打开追踪像素，避免 .vip 外链图扣分
		} = params;

		const { recipients, receiveEmailList } = await this.buildRecipients(c, receiveEmail);
		receiveEmail = receiveEmailList;

		const { resendTokens, r2Domain, send, domainList, customDomain } = await settingService.query(c);

		let { imageDataList, html } = await attService.toImageUrlHtml(c, content);

		const publicBaseUrl = domainUtils.getPublicBaseUrl(c, customDomain) || domainUtils.getPublicBaseUrl(c, domainList?.[0]?.replace(/^@/, ''));
		const sanitizeOpts = {
			baseUrl: publicBaseUrl,
			// Ignore r2Domain for allowlist: Pigeo HTML may hardcode dead hosts like amail.*
			r2Domain: '',
			customDomain,
			domainList,
			requestUrl: c.req.url
		};
		html = this.sanitizeOutgoingHtml(html, sanitizeOpts);
		// Always scrub text; if empty, derive from cleaned HTML
		text = String(text || '').trim()
			? this.sanitizeOutgoingText(text, sanitizeOpts)
			: emailUtils.htmlToText(html);

		//判断是否关闭发件功能
		if (send === settingConst.send.CLOSE) {
			throw new BizError(t('disabledSend'), 403);
		}

		const userRow = await userService.selectById(c, userId);
		const roleRow = await roleService.selectById(c, userRow.type);

		//判断接收方是不是全部为站内邮箱
		const allInternal = receiveEmail.every(email => {
			const domain = '@' + emailUtils.getDomain(email);
			return domainList.includes(domain);
		});

		if (c.env.admin !== userRow.email) {

			//发件被禁用
			if (roleRow.sendType === 'ban') {
				throw new BizError(t('bannedSend'), 403);
			}

			//发件被禁用
			if (roleRow.sendType === 'internal' && !allInternal) {
				throw new BizError(t('onlyInternalSend'), 403);
			}

		}

		//如果不是管理员，权限设置了发送次数
		if (c.env.admin !== userRow.email && roleRow.sendCount) {

			if (userRow.sendCount >= roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLimit'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLimit'), 403);
			}

			if (userRow.sendCount + receiveEmail.length > roleRow.sendCount) {
				if (roleRow.sendType === 'day') throw new BizError(t('daySendLack'), 403);
				if (roleRow.sendType === 'count') throw new BizError(t('totalSendLack'), 403);
			}

		}

		const accountRow = await accountService.selectById(c, accountId);

		if (!accountRow) {
			throw new BizError(t('senderAccountNotExist'));
		}

		if (accountRow.userId !== userId) {
			throw new BizError(t('sendEmailNotCurUser'));
		}

		if (c.env.admin !== userRow.email) {
			//用户没有这个域名的使用权限
			if(!roleService.hasAvailDomainPerm(roleRow.availDomain, accountRow.email)) {
				throw new BizError(t('noDomainPermSend'),403)
			}

		}

		const domain = emailUtils.getDomain(accountRow.email);
		const resendToken = resendTokens[domain];
		const hasCloudflareEmail = !!c.env.email;

		//如果接收方存在站外邮箱，又没有发信服务
		if (!hasCloudflareEmail && !resendToken && !allInternal) {
			throw new BizError(t('noSendProvider'));
		}

		//没有发件人名字自动截取
		if (!name) {
			name = emailUtils.getName(accountRow.email);
		}

		let emailRow = {
			messageId: null
		};

		//如果是回复邮件
		if (sendType === 'reply') {

			emailRow = await this.selectById(c, emailId);

			if (!emailRow) {
				throw new BizError(t('notExistEmailReply'));
			}

		}

		let sendResult = {};
		let sentByCloudflare = false;
		const openTrackId = skipOpenTrack ? null : crypto.randomUUID();
		if (openTrackId) {
			html = this.injectOpenTrackPixel(c, html, openTrackId, publicBaseUrl);
		} else {
			// Still strip any leftover track pixels from forwarded/API HTML
			html = (html || '').replace(/<img\b[^>]*\/api\/track\/open\/[^>]*>/gi, '');
		}

		const sendParams = {
			name,
			accountEmail: accountRow.email,
			receiveEmail,
			subject,
			text,
			html,
			attachments: [...imageDataList, ...attachments],
			sendType,
			messageId: emailRow.messageId
		};

		// 站外邮件：优先 Cloudflare，失败且配置了 Resend Token 时回退
		if (!allInternal) {
			let cfError = null;

			if (hasCloudflareEmail) {
				try {
					sendResult = await this.sendByCloudflareEmail(c, sendParams);
					sentByCloudflare = !sendResult?.error;
					if (sendResult?.error) {
						cfError = new Error(sendResult.error.message || 'Cloudflare Email send failed');
					}
				} catch (e) {
					cfError = e;
					sentByCloudflare = false;
				}
			}

			if (!sentByCloudflare) {
				if (!resendToken) {
					throw cfError ? new BizError(cfError.message || String(cfError)) : new BizError(t('noSendProvider'));
				}
				console.warn('Cloudflare Email send failed, fallback to Resend:', cfError?.message || cfError);
				sendResult = await this.sendByResend(resendToken, sendParams);
			}
		}

		const { data, error } = sendResult;


		if (error) {
			throw new BizError(error.message);
		}

		imageDataList = imageDataList.map(item => ({...item, contentId: `<${item.contentId}>`}))

		//把图片标签cid标签切换会通用url
		html = this.imgReplace(html, imageDataList, r2Domain);

		//封装数据保存到数据库
		const emailData = {};
		emailData.sendEmail = accountRow.email;
		emailData.name = name;
		emailData.subject = subject;
		emailData.content = html;
		emailData.text = text;
		emailData.accountId = accountId;
		emailData.status = sentByCloudflare ? emailConst.status.DELIVERED : emailConst.status.SENT;
		emailData.type = emailConst.type.SEND;
		emailData.userId = userId;
		emailData.resendEmailId = data?.id;
		emailData.opened = 0;

		emailData.recipient = JSON.stringify(recipients);
		emailData.toEmail = recipients[0]?.address || '';
		emailData.toName = recipients[0]?.name || '';

		if (sendType === 'reply') {
			emailData.inReplyTo = emailRow.messageId;
			emailData.relation = emailRow.messageId;
		}

		//如果权限有发送次数增加用户发送次数
		if (roleRow.sendCount && roleRow.sendType !== 'internal') {
			await userService.incrUserSendCount(c, receiveEmail.length, userId);
		}

		//保存到数据库并返回结果
		const emailResult = await orm(c).insert(email).values(emailData).returning().get();

		if (openTrackId) {
			await c.env.kv.put(kvConst.OPEN_TRACK + openTrackId, String(emailResult.emailId), { expirationTtl: 60 * 60 * 24 * 180 });
		}

		//保存内嵌附件
		if (imageDataList.length > 0) {
			if (imageDataList.length > 10) {
				throw new BizError(t('imageAttLimit'));
			}
			await attService.saveArticleAtt(c, imageDataList, userId, accountId, emailResult.emailId);
		}

		//保存普通附件
		if (attachments?.length > 0) {
			if (attachments.length > 10) {
				throw new BizError(t('attLimit'));
			}
			await attService.saveSendAtt(c, attachments, userId, accountId, emailResult.emailId);
		}

		const attList = await attService.selectByEmailIds(c, [emailResult.emailId]);
		emailResult.attList = attList;

		//如果全是站内接收方，直接写入数据库
		if (allInternal) {
			await this.HandleOnSiteEmail(c, receiveEmail, emailResult, attList);
		}

		const dateStr = dayjs().format('YYYY-MM-DD');
		let daySendTotal = await c.env.kv.get(kvConst.SEND_DAY_COUNT + dateStr);

		//记录每天发件次数统计
		if (!daySendTotal) {
			await c.env.kv.put(kvConst.SEND_DAY_COUNT + dateStr, JSON.stringify(receiveEmail.length), { expirationTtl: 60 * 60 * 24 });
		} else  {
			daySendTotal = Number(daySendTotal) + receiveEmail.length
			await c.env.kv.put(kvConst.SEND_DAY_COUNT + dateStr, JSON.stringify(daySendTotal), { expirationTtl: 60 * 60 * 24 });
		}

		return [ emailResult ];
	},

	buildListUnsubscribeHeaders(accountEmail) {
		const address = String(accountEmail || '').trim();
		if (!address || !address.includes('@')) {
			return {};
		}
		return {
			'List-Unsubscribe': `<mailto:${address}?subject=unsubscribe>`
		};
	},

	async sendByCloudflareEmail(c, params) {
		const sendForm = {
			from: { email: params.accountEmail, name: params.name },
			to: [...params.receiveEmail],
			subject: params.subject
		};

		if (params.text) {
			sendForm.text = params.text;
		}

		if (params.html) {
			sendForm.html = params.html;
		}

		const attachments = await this.toCloudflareAttachments(params.attachments);
		if (attachments.length > 0) {
			sendForm.attachments = attachments;
		}

		const headers = {
			...this.buildListUnsubscribeHeaders(params.accountEmail)
		};
		if (params.sendType === 'reply' && params.messageId) {
			headers['in-reply-to'] = params.messageId;
			headers['references'] = params.messageId;
		}
		if (Object.keys(headers).length > 0) {
			sendForm.headers = headers;
		}

		const result = await c.env.email.send(sendForm);

		return {
			data: {
				id: result.messageId
			}
		};
	},

	async sendByResend(resendToken, params) {
		const resend = new Resend(resendToken);

		const sendForm = {
			from: `${params.name} <${params.accountEmail}>`,
			to: [...params.receiveEmail],
			subject: params.subject,
			text: params.text,
			html: params.html,
			attachments: await this.toResendAttachments(params.attachments)
		};

		const headers = {
			...this.buildListUnsubscribeHeaders(params.accountEmail)
		};
		if (params.sendType === 'reply') {
			headers['in-reply-to'] = params.messageId;
			headers['references'] = params.messageId;
		}
		if (Object.keys(headers).length > 0) {
			sendForm.headers = headers;
		}

		return await resend.emails.send(sendForm);
	},

	async toCloudflareAttachments(attachments) {
		const arrayBufferAttachments = await this.toArrayBufferAttachments(attachments);

		return arrayBufferAttachments.map(attachment => {
			const item = {
				content: attachment.content,
				filename: attachment.filename,
				type: attachment.mimeType || attachment.contentType || attachment.type || 'application/octet-stream',
				disposition: attachment.contentId ? 'inline' : 'attachment'
			};

			if (attachment.contentId) {
				item.contentId = attachment.contentId.replace(/^<|>$/g, '');
			}

			return item;
		});
	},

	async toResendAttachments(attachments = []) {
		const result = [];

		for (const attachment of attachments) {
			const content = await this.toAttachmentBase64(attachment);
			if (!content) {
				continue;
			}

			result.push({
				...attachment,
				content,
				contentType: attachment.contentType || attachment.mimeType || attachment.type || 'application/octet-stream'
			});
		}

		return result;
	},

	async toArrayBufferAttachments(attachments = []) {
		const result = [];

		for (const attachment of attachments) {
			const content = await this.toAttachmentArrayBuffer(attachment);
			if (!content) {
				continue;
			}

			result.push({ ...attachment, content });
		}

		return result;
	},

	async toAttachmentBase64(attachment) {
		let content = attachment.content;

		if (!content) {
			return null;
		}

		if (typeof content === 'string') {
			if (content.startsWith('data:')) {
				content = content.split(',')[1] || content;
			}
			return content.replace(/\s+/g, '');
		}

		const arrayBuffer = await this.toAttachmentArrayBuffer(attachment);
		if (!arrayBuffer) {
			return null;
		}

		const bytes = new Uint8Array(arrayBuffer);
		let binary = '';

		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}

		return btoa(binary);
	},

	async toAttachmentArrayBuffer(attachment) {
		let content = attachment.content;

		if (!content) {
			return null;
		}

		if (content instanceof ArrayBuffer) {
			return content;
		}

		if (content instanceof Uint8Array) {
			return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
		}

		if (typeof content === 'string') {
			if (content.startsWith('data:')) {
				content = content.split(',')[1] || content;
			}
			return fileUtils.base64ToUint8Array(content.replace(/\s+/g, '')).buffer;
		}

		return content;
	},

	//处理站内邮件发送
	async HandleOnSiteEmail(c, receiveEmail, sendEmailData, attList) {

		const { noRecipient  } = await settingService.query(c);

		//查询所有收件人账号信息
		let accountList = await orm(c).select().from(account).where(inArray(account.email, receiveEmail)).all();

		// 对于含+未精确匹配的收件人，获取基础地址账号
		const plusEmails = receiveEmail.filter(
			e => e.includes('+') && !accountList.some(a => a.email === e)
		);
		const baseAccounts = [];
		if (plusEmails.length > 0) {
			const baseEmails = [...new Set(
				plusEmails.map(e => emailUtils.getBaseEmail(e)).filter(Boolean)
			)];
			const existing = new Set(accountList.map(a => a.email));
			const needed = baseEmails.filter(e => !existing.has(e));
			if (needed.length > 0) {
				const rows = await orm(c).select().from(account)
					.where(inArray(account.email, needed)).all();
				baseAccounts.push(...rows);
			}
		}

		// 合并精确匹配和基础地址匹配的账号用于权限查询
		const allAccounts = [...accountList, ...baseAccounts];

		//查询所有收件人权限身份
		const userIds = allAccounts.map(accountRow => accountRow.userId);
		let roleList = await roleService.selectByUserIds(c, userIds);

		//封装数据库准备保存到数据库
		const emailDataList = [];

		for (const email of receiveEmail) {

			//把发件人邮件改成收件
			const emailValues = {...sendEmailData}
			emailValues.status = emailConst.status.RECEIVE;
			emailValues.type = emailConst.type.RECEIVE;
			emailValues.toEmail = email;
			emailValues.toName = emailUtils.getName(email);
			emailValues.emailId = null;

			let accountRow = allAccounts.find(accountRow => accountRow.email === email);

			// 精确匹配不到时回退到主地址（去掉 +tag）
			if (!accountRow && email.includes('+')) {
				const baseEmail = emailUtils.getBaseEmail(email);
				accountRow = allAccounts.find(accountRow => accountRow.email === baseEmail);
			}

			//如果收件人存在就把邮件信息改成收件人的
			if (accountRow) {

				//设置给收件人保存
				emailValues.userId = accountRow.userId;
				emailValues.accountId = accountRow.accountId;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.RECEIVE;
				emailValues.opened = 0;
				if (!emailValues.relation) {
					emailValues.relation = `onsite-send:${sendEmailData.emailId}`;
				}

				const roleRow = roleList.find(roleRow => roleRow.userId === accountRow.userId);

				let { banEmail, availDomain } = roleRow;

				//如果收件人没有这个域名的使用权限和有邮件拦截，就把邮件改为拒收状态
				if (email !== c.env.admin) {

					if (!roleService.hasAvailDomainPerm(availDomain, email)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is not authorized to use this domain.`;
					} else if(roleService.isBanEmail(banEmail, sendEmailData.sendEmail)) {
						emailValues.status = emailConst.status.BOUNCED;
						emailValues.message = `The recipient <${email}> is disabled from receiving emails.`;
					}

				}

				emailDataList.push(emailValues);

			} else {

				//设置无收件人邮件信息
				emailValues.userId = 0;
				emailValues.accountId = 0;
				emailValues.type = emailConst.type.RECEIVE;
				emailValues.status = emailConst.status.NOONE;

				//如果无人收件关闭改为拒收
				if (noRecipient === settingConst.noRecipient.CLOSE) {
					emailValues.status = emailConst.status.BOUNCED;
					emailValues.message = `Recipient not found: <${email}>`;
				}

				emailDataList.push(emailValues);

			}

		}

		//保存邮件
		const receiveEmailList = emailDataList.filter(emailRow => emailRow.status === emailConst.status.RECEIVE || emailRow.status === emailConst.status.NOONE);

		for (const emailData of receiveEmailList) {

			const emailRow = await orm(c).insert(email).values(emailData).returning().get();

			//设置附件保存
			for (const attRow of attList) {
				const attValues = {...attRow};
				attValues.emailId = emailRow.emailId;
				attValues.accountId = emailRow.accountId;
				attValues.userId = emailRow.userId;
				attValues.attId = null;
				await orm(c).insert(att).values(attValues).run();
			}

		}

		const bouncedEmail = emailDataList.find(emailRow => emailRow.status === emailConst.status.BOUNCED);


		let status = emailConst.status.DELIVERED;
		let message = ''
		//如果有拒收邮件，就把发件人的邮件改成拒收
		if (bouncedEmail) {
			const messageJson = { message: bouncedEmail.message };
			message = JSON.stringify(messageJson);
			status = emailConst.status.BOUNCED;
		}

		await orm(c).update(email).set({ status, message: message }).where(eq(email.emailId, sendEmailData.emailId)).run();

	},

	imgReplace(content, cidAttList, r2domain) {

		if (!content) {
			return ''
		}

		const { document } = parseHTML(content);

		const images = Array.from(document.querySelectorAll('img'));

		const useAtts = []
		r2domain = domainUtils.toOssDomain(r2domain)

		for (const img of images) {

			const src = img.getAttribute('src');

			// Open-track pixels must stay absolute worker URLs; never rewrite to r2 {{domain}}
			if (domainUtils.isOpenTrackUrl(src)) {
				continue;
			}

			if (src && src.startsWith('cid:') && cidAttList) {

				const cid = src.replace(/^cid:/, '');
				const attCidIndex = cidAttList.findIndex(cidAtt => cidAtt.contentId.replace(/^<|>$/g, '') === cid);

				if (attCidIndex > -1) {
					const cidAtt = cidAttList[attCidIndex];
					img.setAttribute('src', '{{domain}}' + cidAtt.key);
					useAtts.push(cidAtt)
				}

			}

			if (r2domain && src && src.startsWith(r2domain + '/')) {
				img.setAttribute('src', src.replace(r2domain + '/', '{{domain}}'));
			}

		}

		useAtts.forEach(att => {
			att.type = attConst.type.EMBED
		})

		return document.toString();
	},

	/**
	 * Normalize outbound HTML to reduce mail-tester / SpamAssassin penalties:
	 * absolute links, capped font sizes, strip stale open-track pixels,
	 * and drop unconfigured same-apex hosts (e.g. amail.example.com).
	 */
	sanitizeOutgoingHtml(html, options = {}) {
		if (!html) {
			return '';
		}

		const opts = typeof options === 'string' ? { baseUrl: options } : (options || {});
		const { document } = parseHTML(html);
		const base = String(opts.baseUrl || '').replace(/\/$/, '');
		const allowed = domainUtils.buildAllowedMailHosts({
			publicBaseUrl: base,
			r2Domain: opts.r2Domain,
			customDomain: opts.customDomain,
			domainList: opts.domainList,
			requestUrl: opts.requestUrl
		});

		const toAbsolute = (raw) => {
			const value = String(raw || '').trim();
			if (!value || value.startsWith('#') || value.startsWith('mailto:') || value.startsWith('tel:') || value.startsWith('cid:') || value.startsWith('data:')) {
				return value;
			}
			if (/^https?:\/\//i.test(value)) {
				return value;
			}
			if (!base) {
				return value;
			}
			if (value.startsWith('//')) {
				return 'https:' + value;
			}
			if (value.startsWith('/')) {
				return base + value;
			}
			return `${base}/${value.replace(/^\.\//, '')}`;
		};

		const isUnsafeManagedHostUrl = (raw) => {
			if (!raw || !/^https?:\/\//i.test(raw)) return false;
			const host = domainUtils.hostnameOf(raw);
			return domainUtils.isUnconfiguredApexSubdomain(host, allowed);
		};

		const scrubCssUrls = (style) => {
			if (!style || !/url\s*\(/i.test(style)) return style;
			return style.replace(/url\s*\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (match, _q, url) => {
				const abs = toAbsolute(String(url || '').trim());
				if (isUnsafeManagedHostUrl(abs)) {
					return 'url()';
				}
				return match;
			});
		};

		document.querySelectorAll('img').forEach(img => {
			const src = img.getAttribute('src');
			if (!src) return;

			if (domainUtils.isOpenTrackUrl(src) && !/^https?:\/\//i.test(src)) {
				// Drop stale relative track pixels; a fresh absolute one is injected later
				img.remove();
				return;
			}

			const abs = toAbsolute(src);
			if (isUnsafeManagedHostUrl(abs)) {
				img.remove();
				return;
			}
			if (abs !== src) {
				img.setAttribute('src', abs);
			}
		});

		document.querySelectorAll('a[href]').forEach(a => {
			const href = a.getAttribute('href');
			if (!href) return;
			const abs = toAbsolute(href);
			if (isUnsafeManagedHostUrl(abs)) {
				const parent = a.parentNode;
				if (parent) {
					while (a.firstChild) {
						parent.insertBefore(a.firstChild, a);
					}
					a.remove();
				} else {
					a.removeAttribute('href');
				}
				return;
			}
			if (abs !== href) {
				a.setAttribute('href', abs);
			}
		});

		const MAX_FONT_PX = 16;
		const rewriteFontSize = (style) => {
			if (!style) return style;
			return style.replace(/font-size\s*:\s*([^;]+)/gi, (match, value) => {
				const raw = String(value).trim().toLowerCase();
				let px = null;
				if (raw.endsWith('px')) {
					px = parseFloat(raw);
				} else if (raw.endsWith('pt')) {
					px = parseFloat(raw) * (96 / 72);
				} else if (raw.endsWith('em') || raw.endsWith('rem')) {
					px = parseFloat(raw) * 16;
				} else if (/^\d+(\.\d+)?$/.test(raw)) {
					px = parseFloat(raw);
				}
				if (px != null && !Number.isNaN(px) && px > MAX_FONT_PX) {
					return `font-size:${MAX_FONT_PX}px`;
				}
				return match;
			});
		};

		document.querySelectorAll('[style]').forEach(el => {
			let style = el.getAttribute('style') || '';
			style = rewriteFontSize(style);
			style = scrubCssUrls(style);
			if (style) el.setAttribute('style', style);
		});

		document.querySelectorAll('font[size]').forEach(el => {
			const size = Number(el.getAttribute('size'));
			if (!Number.isNaN(size) && size > 3) {
				el.setAttribute('size', '3');
			}
		});

		// Catch leftover URLs in VML / comments / odd attributes that linkedom may keep
		return domainUtils.stripUnsafeManagedUrls(document.toString(), allowed);
	},

	sanitizeOutgoingText(text, options = {}) {
		if (!text) return '';
		const opts = options || {};
		const base = String(opts.baseUrl || '').replace(/\/$/, '');
		const allowed = domainUtils.buildAllowedMailHosts({
			publicBaseUrl: base,
			r2Domain: opts.r2Domain,
			customDomain: opts.customDomain,
			domainList: opts.domainList,
			requestUrl: opts.requestUrl
		});
		return domainUtils.stripUnsafeManagedUrls(text, allowed)
			.replace(/[ \t]+\n/g, '\n')
			.replace(/\n{3,}/g, '\n\n')
			.trim();
	},

	selectById(c, emailId) {
		return orm(c).select().from(email).where(
			and(eq(email.emailId, emailId),
				eq(email.isDel, isDel.NORMAL)))
			.get();
	},

	async latest(c, params, userId) {
		let { emailId, accountId, allReceive, spam } = params;
		allReceive = Number(allReceive);

		if (isNaN(allReceive)) {
			let accountRow = await accountService.selectById(c, accountId);
			allReceive = accountRow.allReceive;
		}

		const spamCond = (spam === '1' || spam === 1)
			? eq(email.isSpam, emailConst.isSpam.SPAM)
			: eq(email.isSpam, emailConst.isSpam.NORMAL);

		const list = await orm(c).select({ ...emailListColumns }).from(email)
			.innerJoin(
				account,
				eq(account.accountId, email.accountId)
			)
			.where(
				and(
					gt(email.emailId, emailId),
					eq(email.userId, userId),
					eq(email.isDel, isDel.NORMAL),
					eq(account.isDel, isDel.NORMAL),
					allReceive ? undefined : eq(email.accountId, accountId),
					eq(email.type, emailConst.type.RECEIVE),
					spamCond,
				))
			.orderBy(desc(email.emailId))
			.limit(20);

		await this.emailAddAtt(c, list);
		for (const item of list) {
			item.listText = this.toListText(item);
		}
		return list;
	},

	async physicsDelete(c, params) {
		let { emailIds } = params;
		emailIds = emailIds.split(',').map(Number);
		await attService.removeByEmailIds(c, emailIds);
		await starService.removeByEmailIds(c, emailIds);
		await orm(c).delete(email).where(inArray(email.emailId, emailIds)).run();
	},

	async physicsDeleteUserIds(c, userIds) {
		await attService.removeByUserIds(c, userIds);
		await orm(c).delete(email).where(inArray(email.userId, userIds)).run();
	},

	updateEmailStatus(c, params) {
		const { status, resendEmailId, message } = params;
		return orm(c).update(email).set({
			status: status,
			message: message
		}).where(eq(email.resendEmailId, resendEmailId)).returning().get();
	},

	markEmailOpened(c, resendEmailId) {
		return orm(c).update(email).set({
			opened: emailConst.opened.OPENED
		}).where(eq(email.resendEmailId, resendEmailId)).returning().get();
	},

	async trackOpen(c, trackId) {
		if (!trackId) return;
		const emailId = Number(await c.env.kv.get(kvConst.OPEN_TRACK + trackId));
		if (!emailId) return;
		await orm(c).update(email).set({
			opened: emailConst.opened.OPENED
		}).where(eq(email.emailId, emailId)).run();
	},

	parseAddress(input) {
		if (input && typeof input === 'object') {
			return {
				address: String(input.address || input.email || '').trim(),
				name: String(input.name || '').trim()
			};
		}

		const str = String(input || '').trim();
		const matched = str.match(/^(.*)<([^>]+)>$/);
		if (matched) {
			return {
				name: matched[1].replace(/^["'\s]+|["'\s]+$/g, ''),
				address: matched[2].trim()
			};
		}

		return { name: '', address: str };
	},

	async buildRecipients(c, receiveEmail = []) {
		const list = Array.isArray(receiveEmail) ? receiveEmail : [receiveEmail];
		const receiveEmailList = [];
		const recipients = [];

		for (const item of list) {
			const parsed = this.parseAddress(item);
			if (!parsed.address) continue;

			let name = parsed.name;
			if (!name) {
				const accountRow = await accountService.selectByEmailIncludeDel(c, parsed.address);
				if (accountRow && accountRow.isDel !== isDel.DELETE && accountRow.name) {
					name = accountRow.name;
				}
			}

			receiveEmailList.push(parsed.address);
			recipients.push({
				address: parsed.address,
				name: name || ''
			});
		}

		return { recipients, receiveEmailList };
	},

	injectOpenTrackPixel(c, html, trackId, publicBaseUrl) {
		const base = String(publicBaseUrl || domainUtils.getPublicBaseUrl(c)).replace(/\/$/, '');
		if (!base || !trackId) {
			return html || '';
		}

		// Remove previous open-track pixels (relative or absolute) to avoid broken duplicate links
		let cleaned = html || '';
		cleaned = cleaned.replace(/<img\b[^>]*\/api\/track\/open\/[^>]*>/gi, '');

		const pixel = `<img src="${base}/api/track/open/${trackId}" width="1" height="1" alt="" style="display:none!important;width:1px;height:1px;border:0;overflow:hidden;" />`;

		if (!cleaned) {
			return `<div>${pixel}</div>`;
		}

		if (/<\/body>/i.test(cleaned)) {
			return cleaned.replace(/<\/body>/i, `${pixel}</body>`);
		}

		return `${cleaned}${pixel}`;
	},

	async selectUserEmailCountList(c, userIds, type, del = isDel.NORMAL) {
		const result = await orm(c)
			.select({
				userId: email.userId,
				count: count(email.emailId)
			})
			.from(email)
			.where(and(
				inArray(email.userId, userIds),
				eq(email.type, type),
				eq(email.isDel, del),
				ne(email.status, emailConst.status.SAVING),
			))
			.groupBy(email.userId);
		return result;
	},

	async allList(c, params) {

		let { emailId, size, name, subject, accountEmail, userEmail, type, timeSort, full, address, startTime, endTime, unread, opened, spam } = params;

		size = Number(size);
		emailId = Number(emailId) || 0;
		timeSort = Number(timeSort);
		full = Number(full);

		if (type === undefined) {
			type = 'receive';
		}

		if (isNaN(size)) {
			size = 10;
		}

		if (size > 50) {
			size = 50;
		}

		if (isNaN(full)) {
			full = 1;
		}

		full = full === 1;

		const filterOpts = { emailId, name, subject, accountEmail, userEmail, type, timeSort, address, startTime, endTime, unread, opened, spam };
		const filters = this.allEmailListFilters(filterOpts);
		const countFilters = this.allEmailListFilters({ ...filterOpts, withCursor: false });
		const columns = full ? emailListColumns : emailBriefColumns;

		const query = orm(c).select({ ...columns, userEmail: user.email })
			.from(email)
			.leftJoin(user, eq(email.userId, user.userId))
			.where(and(...filters));

		// count 不搜用户时无需 join user
		const queryCount = userEmail
			? orm(c).select({ total: count() })
				.from(email)
				.leftJoin(user, eq(email.userId, user.userId))
				.where(and(...countFilters))
			: orm(c).select({ total: count() })
				.from(email)
				.where(and(...countFilters));

		if (timeSort) {
			query.orderBy(asc(email.emailId));
		} else {
			query.orderBy(desc(email.emailId));
		}

		const listQuery = query.limit(size).all();
		const totalQuery = queryCount.get();
		const latestEmailQuery = orm(c).select({
			emailId: email.emailId,
			accountId: email.accountId,
			userId: email.userId,
		}).from(email)
			.where(eq(email.type, emailConst.type.RECEIVE))
			.orderBy(desc(email.emailId)).limit(1).get();

		let [list, totalRow, latestEmail] = await Promise.all([listQuery, totalQuery, latestEmailQuery]);

		if (full) {
			await this.emailAddAtt(c, list);
		} else {
			this.applyListText(list);
		}

		if (!latestEmail) {
			latestEmail = {
				emailId: 0,
				accountId: 0,
				userId: 0,
			}
		}

		return { list: list, total: totalRow.total, latestEmail };
	},

	async allEmailLatest(c, params) {

		const { emailId, type, spam } = params;

		const spamCond = (spam === '1' || spam === 1 || type === 'spam')
			? eq(email.isSpam, emailConst.isSpam.SPAM)
			: spam === 'all'
				? undefined
				: eq(email.isSpam, emailConst.isSpam.NORMAL);

		let list = await orm(c).select({ ...emailListColumns, userEmail: user.email }).from(email)
			.leftJoin(user, eq(email.userId, user.userId))
			.where(
				and(
					gt(email.emailId, emailId),
					eq(email.type, emailConst.type.RECEIVE),
					spamCond,
				))
			.orderBy(desc(email.emailId))
			.limit(20);

		await this.emailAddAtt(c, list);
		for (const item of list) {
			item.listText = this.toListText(item);
		}
		return list;
	},

	async emailAddAtt(c, list) {

		const emailIds = list.map(item => item.emailId);

		if (emailIds.length > 0) {

			const attList = await attService.selectByEmailIds(c, emailIds);

			list.forEach(emailRow => {
				const atts = attList.filter(attRow => attRow.emailId === emailRow.emailId);
				emailRow.attList = atts;
			});
		}
	},

	async restoreByUserId(c, userId) {
		await orm(c).update(email).set({ isDel: isDel.NORMAL }).where(eq(email.userId, userId)).run();
	},

	async completeReceive(c, status, emailId) {
		return await orm(c).update(email).set({
			isDel: isDel.NORMAL,
			status: status
		}).where(eq(email.emailId, emailId)).returning().get();
	},

	async completeReceiveAll(c) {
		// 用 EXISTS 走 status=6 部分索引 + account 主键；避免 IN (SELECT account_id FROM account) 触发全盘扫描
		await c.env.db.prepare(
			`UPDATE email
			 SET status = ${emailConst.status.RECEIVE}
			 WHERE status = ${emailConst.status.SAVING}
			   AND EXISTS (SELECT 1 FROM account WHERE account.account_id = email.account_id)`
		).run();
		await c.env.db.prepare(
			`UPDATE email
			 SET status = ${emailConst.status.NOONE}
			 WHERE status = ${emailConst.status.SAVING}`
		).run();
	},

	async autoClean(c) {
		const { autoCleanDays, autoCleanExclude } = await settingService.query(c);
		const days = Number(autoCleanDays);

		if (!days || days <= 0) {
			return;
		}

		const cutoff = dayjs().subtract(days, 'day').format('YYYY-MM-DD HH:mm:ss');
		const excludeEmails = String(autoCleanExclude || '')
			.split(/[,，]/)
			.map(item => item.trim())
			.filter(Boolean);

		let excludeUserIds = [];
		if (excludeEmails.length) {
			const rows = await orm(c)
				.select({ userId: user.userId })
				.from(user)
				.where(sql`lower(${user.email}) IN (${sql.join(excludeEmails.map(email => sql`${email.toLowerCase()}`), sql`, `)})`)
				.all();
			excludeUserIds = rows.map(row => row.userId);
		}

		const batchSize = 95;

		while (true) {
			const conditions = [lt(email.createTime, cutoff)];
			if (excludeUserIds.length) {
				conditions.push(notInArray(email.userId, excludeUserIds));
			}

			const rows = await orm(c)
				.select({ emailId: email.emailId })
				.from(email)
				.where(and(...conditions))
				.limit(batchSize)
				.all();

			if (!rows.length) {
				break;
			}

			const emailIds = rows.map(row => row.emailId);
			await this.physicsDelete(c, { emailIds: emailIds.join(',') });

			if (rows.length < batchSize) {
				break;
			}
		}
	},

	async batchDelete(c, params) {
		let { sendName, sendEmail, toEmail, subject, startTime, endTime, type  } = params

		let right = type === 'left' || type === 'include'
		let left = type === 'include'

		const conditions = []

		if (sendName) {
			conditions.push(like(email.name,`${left ? '%' : ''}${sendName}${right ? '%' : ''}`))
		}

		if (subject) {
			conditions.push(like(email.subject,`${left ? '%' : ''}${subject}${right ? '%' : ''}`))
		}

		if (sendEmail) {
			conditions.push(like(email.sendEmail,`${left ? '%' : ''}${sendEmail}${right ? '%' : ''}`))
		}

		if (toEmail) {
			conditions.push(like(email.toEmail,`${left ? '%' : ''}${toEmail}${right ? '%' : ''}`))
		}

		if (startTime && endTime) {
			conditions.push(gte(email.createTime,`${startTime}`))
			conditions.push(lte(email.createTime,`${endTime}`))
		}

		if (conditions.length === 0) {
			return;
		}

		const emailIdsRow = await orm(c).select({emailId: email.emailId}).from(email).where(conditions.length > 1 ? and(...conditions) : conditions[0]).all();

		const emailIds = emailIdsRow.map(row => row.emailId);

		if (emailIds.length === 0){
			return;
		}

		await attService.removeByEmailIds(c, emailIds);

		await orm(c).delete(email).where(conditions.length > 1 ? and(...conditions) : conditions[0]).run();
	},

	async physicsDeleteByAccountId(c, accountId) {
		await attService.removeByAccountId(c, accountId);
		await orm(c).delete(email).where(eq(email.accountId, accountId)).run();
	},

	async read(c, params, userId) {
		const { emailIds } = params;
		const rows = await orm(c).select({
			emailId: email.emailId,
			type: email.type,
			relation: email.relation
		}).from(email).where(and(eq(email.userId, userId), inArray(email.emailId, emailIds))).all();

		await orm(c).update(email).set({ unread: emailConst.unread.READ }).where(and(eq(email.userId, userId), inArray(email.emailId, emailIds)));

		const sendIds = rows
			.filter(row => row.type === emailConst.type.RECEIVE && String(row.relation || '').startsWith('onsite-send:'))
			.map(row => Number(String(row.relation).slice('onsite-send:'.length)))
			.filter(id => !Number.isNaN(id) && id > 0);

		if (sendIds.length > 0) {
			await orm(c).update(email).set({ opened: emailConst.opened.OPENED }).where(inArray(email.emailId, sendIds)).run();
		}
	},

	normalizeEmailIds(raw) {
		if (raw == null || raw === '') return [];
		const list = Array.isArray(raw)
			? raw
			: String(raw).split(',');
		return list
			.map(id => Number(id))
			.filter(id => !Number.isNaN(id) && id > 0);
	},

	async canManageAllEmail(c, userId) {
		const operator = userContext.getUser(c);
		if (operator?.email && operator.email === c.env.admin) return true;
		try {
			const keys = await permService.userPermKeys(c, userId);
			return keys.includes('*')
				|| keys.includes('all-email:query')
				|| keys.includes('all-email:delete');
		} catch (e) {
			return false;
		}
	},

	async setSpam(c, params, userId) {
		const emailIds = this.normalizeEmailIds(params.emailIds ?? params.emailId);
		const uid = Number(userId);
		const isSpam = Number(params.isSpam) === emailConst.isSpam.SPAM
			? emailConst.isSpam.SPAM
			: emailConst.isSpam.NORMAL;
		const updateBlacklist = params.updateBlacklist !== false && params.updateBlacklist !== 0 && params.updateBlacklist !== '0';
		const fallbackSender = emailUtils.extractAddress(params.sendEmail);

		if (!emailIds.length) {
			throw new BizError(t('emailNotFound'));
		}

		// Load by id first (all-email may open another user's mail)
		const found = await orm(c).select({
			emailId: email.emailId,
			accountId: email.accountId,
			userId: email.userId,
			sendEmail: email.sendEmail,
			type: email.type,
		}).from(email).where(inArray(email.emailId, emailIds)).all();

		const manageAll = await this.canManageAllEmail(c, uid);
		const rows = found.filter(row => Number(row.userId) === uid || manageAll);

		if (!rows.length) {
			throw new BizError(t('emailNotFound'));
		}

		const ids = rows.map(row => row.emailId);
		await orm(c).update(email).set({ isSpam }).where(
			inArray(email.emailId, ids)
		).run();

		if (updateBlacklist) {
			const byAccount = new Map();
			for (const row of rows) {
				if (row.type !== emailConst.type.RECEIVE) continue;
				const sender = emailUtils.extractAddress(row.sendEmail) || fallbackSender;
				if (!sender) continue;
				const list = byAccount.get(row.accountId) || new Set();
				list.add(sender);
				byAccount.set(row.accountId, list);
			}

			for (const [accountId, senders] of byAccount.entries()) {
				const accountRow = await accountService.selectById(c, accountId);
				if (!accountRow) continue;
				// Owner can always update; admin/all-email can update others' account blacklist
				if (Number(accountRow.userId) !== uid && !manageAll) continue;

				let list = accountService.normalizeBlacklist(accountRow.blacklist);
				if (isSpam === emailConst.isSpam.SPAM) {
					for (const sender of senders) {
						if (!list.includes(sender)) list.push(sender);
					}
				} else {
					list = list.filter(item => !senders.has(item));
				}

				const blacklist = list.join(',');
				try {
					await orm(c).update(account).set({ blacklist }).where(
						eq(account.accountId, accountId)
					).run();
					accountRow.blacklist = blacklist;
				} catch (e) {
					console.warn('setSpam blacklist update failed:', e?.message || e);
				}
			}
		}

		return { emailIds: ids, isSpam };
	},

	async refreshAccountSpam(c, accountId, blacklist) {
		const list = Array.isArray(blacklist)
			? blacklist
			: accountService.normalizeBlacklist(blacklist);

		await orm(c).update(email).set({ isSpam: emailConst.isSpam.NORMAL }).where(
			and(
				eq(email.accountId, accountId),
				eq(email.type, emailConst.type.RECEIVE),
			)
		).run();

		if (!list.length) return;

		const matchConds = list.map(item => {
			if (item.includes('@')) {
				return sql`lower(${email.sendEmail}) = ${item}`;
			}
			return sql`lower(${email.sendEmail}) LIKE ${'%@' + item}`;
		});

		await orm(c).update(email).set({ isSpam: emailConst.isSpam.SPAM }).where(
			and(
				eq(email.accountId, accountId),
				eq(email.type, emailConst.type.RECEIVE),
				or(...matchConds),
			)
		).run();
	},
};

export default emailService;
