import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IntelligencePost } from './intelligence.entity';
import { NewsletterSubscriber } from './newsletter-subscriber.entity';
import { CreateIntelligenceDto } from './dto/create-intelligence.dto';
import { UpdateIntelligenceDto } from './dto/update-intelligence.dto';
import { QueryIntelligenceDto } from './dto/query-intelligence.dto';
import { SubscribeNewsletterDto } from './dto/subscribe-newsletter.dto';
import { IntelligenceStatus } from './enums/intelligence-status.enum';

@Injectable()
export class IntelligenceService {
  constructor(
    @InjectRepository(IntelligencePost)
    private readonly postRepo: Repository<IntelligencePost>,
    @InjectRepository(NewsletterSubscriber)
    private readonly subscriberRepo: Repository<NewsletterSubscriber>,
  ) {}

  private slugify(text: string): string {
    return text
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-');
  }

  private async ensureUniqueSlug(
    baseSlug: string,
    excludeId?: string,
  ): Promise<string> {
    let candidate = baseSlug;
    let counter = 1;

    while (true) {
      const existing = await this.postRepo.findOne({
        where: { slug: candidate },
      });
      if (!existing || existing.id === excludeId) {
        return candidate;
      }
      candidate = `${baseSlug}-${counter++}`;
    }
  }

  // --- PUBLIC QUERIES ---

  async findAllPublished(
    query: QueryIntelligenceDto,
  ): Promise<IntelligencePost[]> {
    const qb = this.postRepo
      .createQueryBuilder('post')
      .where('post.status = :status', { status: IntelligenceStatus.PUBLISHED });

    if (query.type) {
      qb.andWhere('post.type = :type', { type: query.type });
    }

    if (query.pillar) {
      qb.andWhere('post.pillar = :pillar', { pillar: query.pillar });
    }

    if (query.featured === 'true') {
      qb.andWhere('post.isFeatured = :featured', { featured: true });
    }

    if (query.search) {
      qb.andWhere(
        '(LOWER(post.title) LIKE :search OR LOWER(post.summary) LIKE :search)',
        { search: `%${query.search.toLowerCase()}%` },
      );
    }

    return qb
      .orderBy('post.isFeatured', 'DESC')
      .addOrderBy('post.publishedAt', 'DESC')
      .addOrderBy('post.createdAt', 'DESC')
      .getMany();
  }

  async findOnePublishedBySlug(slug: string): Promise<IntelligencePost> {
    const post = await this.postRepo.findOne({
      where: { slug, status: IntelligenceStatus.PUBLISHED },
    });

    if (!post) {
      throw new NotFoundException(
        `Intelligence publication "${slug}" not found`,
      );
    }

    return post;
  }

  // --- ADMIN QUERIES & MUTATIONS ---

  async findAllAdmin(query: QueryIntelligenceDto): Promise<IntelligencePost[]> {
    const qb = this.postRepo.createQueryBuilder('post');

    if (query.type) {
      qb.andWhere('post.type = :type', { type: query.type });
    }
    if (query.pillar) {
      qb.andWhere('post.pillar = :pillar', { pillar: query.pillar });
    }
    if (query.status) {
      qb.andWhere('post.status = :status', { status: query.status });
    }

    return qb.orderBy('post.updatedAt', 'DESC').getMany();
  }

  async findOneAdmin(id: string): Promise<IntelligencePost> {
    const post = await this.postRepo.findOne({ where: { id } });
    if (!post) {
      throw new NotFoundException(`Post with ID "${id}" not found`);
    }
    return post;
  }

  async create(dto: CreateIntelligenceDto): Promise<IntelligencePost> {
    const rawSlug = dto.slug ? this.slugify(dto.slug) : this.slugify(dto.title);
    const slug = await this.ensureUniqueSlug(rawSlug);
    const status = dto.status ?? IntelligenceStatus.DRAFT;

    const post = this.postRepo.create({
      ...dto,
      slug,
      status,
      publishedAt: status === IntelligenceStatus.PUBLISHED ? new Date() : null,
    });

    return this.postRepo.save(post);
  }

  async update(
    id: string,
    dto: UpdateIntelligenceDto,
  ): Promise<IntelligencePost> {
    const post = await this.findOneAdmin(id);

    if (dto.slug || (dto.title && dto.title !== post.title && !post.slug)) {
      const targetSlug = this.slugify(dto.slug ?? dto.title!);
      post.slug = await this.ensureUniqueSlug(targetSlug, id);
    }

    if (
      dto.status === IntelligenceStatus.PUBLISHED &&
      post.status !== IntelligenceStatus.PUBLISHED &&
      !post.publishedAt
    ) {
      post.publishedAt = new Date();
    }

    Object.assign(post, dto);
    return this.postRepo.save(post);
  }

  async remove(id: string): Promise<{ deleted: true; id: string }> {
    const post = await this.findOneAdmin(id);
    await this.postRepo.remove(post);
    return { deleted: true, id };
  }

  // --- NEWSLETTER ---

  async subscribeNewsletter(
    dto: SubscribeNewsletterDto,
  ): Promise<{ subscribed: true }> {
    const normalizedEmail = dto.email.toLowerCase().trim();
    const existing = await this.subscriberRepo.findOne({
      where: { email: normalizedEmail },
    });

    if (existing) {
      if (!existing.isActive) {
        existing.isActive = true;
        existing.consentedAt = new Date();
        await this.subscriberRepo.save(existing);
        return { subscribed: true };
      }
      throw new ConflictException(
        'Email is already subscribed to Remzic Intelligence',
      );
    }

    const subscriber = this.subscriberRepo.create({
      email: normalizedEmail,
      fullName: dto.fullName ?? null,
      organization: dto.organization ?? null,
      isActive: true,
      consentedAt: new Date(),
    });

    await this.subscriberRepo.save(subscriber);
    return { subscribed: true };
  }

  async getSubscribers(): Promise<NewsletterSubscriber[]> {
    return this.subscriberRepo.find({
      order: { createdAt: 'DESC' },
    });
  }
}
